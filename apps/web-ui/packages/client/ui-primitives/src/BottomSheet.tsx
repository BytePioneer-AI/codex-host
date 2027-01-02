/**
 * Zero-dependency mobile-first BottomSheet primitive:
 * - Portaled overlay with scrim click & Escape close
 * - Background scroll lock (ref-counted per document)
 * - Focus lifecycle & mobile back-button dismissal via `useModalLayer`
 * - Whole-sheet 1:1 pull-to-dismiss with momentum projection, rubber-banding,
 *   interruptible WAAPI spring motion, and safe-area / keyboard alignment
 */
import { useEffect, useRef, type KeyboardEventHandler, type ReactNode } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { usePortalContainer } from "./PortalContainer.tsx";
import { SHEET_EXIT_MS, SHEET_REDUCED_FADE_MS } from "./sheet-gesture.ts";
import { useModalLayer } from "./useModalLayer.ts";
import { usePresenceExit } from "./usePresenceExit.ts";
import { useSheetMotion } from "./useSheetMotion.ts";
import css from "./BottomSheet.module.css";

interface ScrollLockRecord {
  count: number;
  prevOverflow: string;
  prevOverscrollBehavior: string;
}

const scrollLocks = new WeakMap<Document, ScrollLockRecord>();

function acquireScrollLock(doc: Document): () => void {
  const body = doc.body;
  if (!body) return () => {};
  let record = scrollLocks.get(doc);
  if (record === undefined) {
    record = {
      count: 0,
      prevOverflow: body.style.overflow,
      prevOverscrollBehavior: body.style.overscrollBehavior,
    };
    scrollLocks.set(doc, record);
    body.style.overflow = "hidden";
    body.style.overscrollBehavior = "contain";
  }
  record.count += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = scrollLocks.get(doc);
    if (current === undefined) return;
    current.count -= 1;
    if (current.count <= 0) {
      body.style.overflow = current.prevOverflow;
      body.style.overscrollBehavior = current.prevOverscrollBehavior;
      scrollLocks.delete(doc);
    }
  };
}

export interface BottomSheetProps {
  readonly open: boolean;
  readonly onClose: () => void;
  /** Accessible dialog title (`aria-label`). */
  readonly title: string;
  /** Optional non-scrolling header rendered below the handle bar. */
  readonly header?: ReactNode;
  readonly children?: ReactNode;
  /** Show top drag handle bar (default `true`). */
  readonly showHandle?: boolean;
  /** Allow scrim tap and pull-down gesture to dismiss (default `true`). */
  readonly dismissible?: boolean;
  readonly className?: string | undefined;
  readonly bodyClassName?: string | undefined;
  readonly shortcutModal?: string | undefined;
  readonly dataSheet?: string | undefined;
  readonly onKeyDownCapture?: KeyboardEventHandler<HTMLDivElement> | undefined;
}

export function BottomSheet({
  open,
  onClose,
  title,
  header,
  children,
  showHandle = true,
  dismissible = true,
  className,
  bodyClassName,
  shortcutModal,
  dataSheet,
  onKeyDownCapture,
}: BottomSheetProps): ReactNode {
  const portalContainer = usePortalContainer();
  const rootRef = useRef<HTMLDivElement>(null);
  const scrimRef = useRef<HTMLDivElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  const dragDismissedRef = useRef(false);
  if (open && dragDismissedRef.current) {
    dragDismissedRef.current = false;
  }

  const { mounted, leaving } = usePresenceExit(open, dragDismissedRef.current ? 0 : SHEET_EXIT_MS, {
    reducedMotionExitMs: dragDismissedRef.current ? 0 : SHEET_REDUCED_FADE_MS,
  });

  useModalLayer(sheetRef, open, onClose);
  useSheetMotion({
    enabled: true,
    mounted,
    open,
    leaving,
    dismissible,
    rootRef,
    sheetRef,
    scrimRef,
    dragDismissedRef,
    onDismiss: onClose,
  });

  useEffect(() => {
    if (!open) return;
    const doc = portalContainer.ownerDocument ?? document;
    return acquireScrollLock(doc);
  }, [open, portalContainer]);

  if (!mounted) return null;

  return createPortal(
    <div
      ref={rootRef}
      className={css.root}
      data-bottom-sheet-root=""
      data-sheet-motion="true"
      data-leaving={leaving ? "true" : undefined}
      inert={leaving || undefined}
      role="presentation"
      onKeyDownCapture={leaving ? undefined : onKeyDownCapture}
    >
      <div
        ref={scrimRef}
        className={css.scrim}
        data-bottom-sheet-scrim=""
        aria-hidden="true"
        onClick={leaving || !dismissible ? undefined : onClose}
      />
      <div
        ref={sheetRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        data-shortcut-modal={shortcutModal}
        data-bottom-sheet={dataSheet ?? ""}
        className={clsx(css.sheet, className)}
      >
        <div className={css.frame}>
          {showHandle && (
            <div
              className={css.handleZone}
              data-sheet-drag-handle=""
              data-dismissible={dismissible ? undefined : "false"}
              aria-hidden="true"
            >
              <div className={css.handleBar} />
            </div>
          )}
          {header !== undefined && <div className={css.header}>{header}</div>}
          <div className={clsx(css.body, bodyClassName)}>{children}</div>
        </div>
      </div>
    </div>,
    portalContainer,
  );
}
