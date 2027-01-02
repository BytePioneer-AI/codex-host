/**
 * Zero-dependency mobile-first BottomSheet primitive:
 * - Portaled overlay with scrim click & Escape close
 * - Background scroll lock (ref-counted per document)
 * - Focus lifecycle & mobile back-button dismissal via `useModalLayer`
 * - Subtle drag-down handle to dismiss, constrained height with safe-area padding
 */
import {
  useEffect,
  useRef,
  type KeyboardEventHandler,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { usePortalContainer } from "./PortalContainer.tsx";
import { useModalLayer } from "./useModalLayer.ts";
import { usePresenceExit } from "./usePresenceExit.ts";
import css from "./BottomSheet.module.css";

const SHEET_EXIT_MS = 140;
const DRAG_DISMISS_THRESHOLD_PX = 64;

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
  className,
  bodyClassName,
  shortcutModal,
  dataSheet,
  onKeyDownCapture,
}: BottomSheetProps): ReactNode {
  const portalContainer = usePortalContainer();
  const sheetRef = useRef<HTMLDivElement>(null);
  const { mounted, leaving } = usePresenceExit(open, SHEET_EXIT_MS);
  const dragStateRef = useRef<{ pointerId: number; startY: number } | null>(null);

  useModalLayer(sheetRef, open, onClose);

  useEffect(() => {
    if (!open) {
      dragStateRef.current = null;
      if (sheetRef.current !== null) {
        sheetRef.current.style.transform = "";
      }
      return;
    }
    const doc = portalContainer.ownerDocument ?? document;
    return acquireScrollLock(doc);
  }, [open, portalContainer]);

  if (!mounted) return null;

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (leaving || (event.pointerType === "mouse" && event.button !== 0)) return;
    dragStateRef.current = { pointerId: event.pointerId, startY: event.clientY };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      /* ignore synthetic pointer events in tests */
    }
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const active = dragStateRef.current;
    if (active === null || active.pointerId !== event.pointerId) return;
    const dy = Math.max(0, event.clientY - active.startY);
    const sheet = sheetRef.current;
    if (sheet !== null) {
      sheet.style.transform = dy > 0 ? `translateY(${Math.round(dy)}px)` : "";
    }
  };

  const finishDrag = (event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean): void => {
    const active = dragStateRef.current;
    if (active === null || active.pointerId !== event.pointerId) return;
    dragStateRef.current = null;
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      /* ignore */
    }
    const dy = cancelled ? 0 : Math.max(0, event.clientY - active.startY);
    if (sheetRef.current !== null) {
      sheetRef.current.style.transform = "";
    }
    if (!cancelled && dy >= DRAG_DISMISS_THRESHOLD_PX) {
      onClose();
    }
  };

  return createPortal(
    <div
      className={css.root}
      data-bottom-sheet-root=""
      data-leaving={leaving ? "true" : undefined}
      inert={leaving || undefined}
      role="presentation"
      onKeyDownCapture={leaving ? undefined : onKeyDownCapture}
    >
      <div
        className={css.scrim}
        data-bottom-sheet-scrim=""
        aria-hidden="true"
        onClick={leaving ? undefined : onClose}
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
        {showHandle && (
          <div
            className={css.handleZone}
            aria-hidden="true"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={(event) => finishDrag(event, false)}
            onPointerCancel={(event) => finishDrag(event, true)}
          >
            <div className={css.handleBar} />
          </div>
        )}
        {header !== undefined && <div className={css.header}>{header}</div>}
        <div className={clsx(css.body, bodyClassName)}>{children}</div>
      </div>
    </div>,
    portalContainer,
  );
}
