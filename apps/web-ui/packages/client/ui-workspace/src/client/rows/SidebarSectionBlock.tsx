import { useLayoutEffect, useRef, type DragEvent, type ReactNode } from "react";
import clsx from "clsx";
import type { SidebarSectionOrderController } from "./use-sidebar-section-order.ts";
import { useTouchWorkspaceDrag } from "./use-touch-workspace-drag.ts";
import { sidebarSectionDropHalf } from "./section-order.ts";
import css from "./SidebarSectionBlock.module.css";

const ORDER_HANDLE_SELECTOR = "[data-sidebar-order-handle]";
const INTERACTIVE_SELECTOR =
  "button, a, input, textarea, select, [role='menuitem'], [data-row-actions]";

/**
 * One top-level sidebar block that can be reordered from its heading.
 * The wrapper owns the drop edges; session, project, and Workspace drags keep
 * their own row-level wiring because only the heading is an order handle.
 */
export function SidebarSectionBlock({
  blockKey,
  controller,
  mouseEnabled,
  className,
  children,
}: {
  readonly blockKey: string;
  readonly controller: SidebarSectionOrderController;
  readonly mouseEnabled: boolean;
  readonly className?: string | undefined;
  readonly children: ReactNode;
}) {
  const blockRef = useRef<HTMLDivElement>(null);
  const interactivePressRef = useRef(false);
  const touchDrag = useTouchWorkspaceDrag({
    enabled: controller.enabled,
    canStart: (event) =>
      event.target instanceof Element && event.target.closest(ORDER_HANDLE_SELECTOR) !== null,
    callbacks: {
      start: () => controller.beginTouchDrag(blockKey),
      move: (clientX, clientY) => controller.moveTouchDrag(blockKey, clientX, clientY),
      finish: (clientX, clientY) => controller.finishTouchDrag(blockKey, clientX, clientY),
      cancel: () => controller.cancelTouchDrag(blockKey),
    },
  });
  const dragging = controller.draggingKey === blockKey;
  const dropHalf = controller.over?.key === blockKey ? controller.over.half : null;
  useLayoutEffect(() => {
    const block = blockRef.current;
    if (block === null) return;
    const handles = block.querySelectorAll<HTMLElement>(ORDER_HANDLE_SELECTOR);
    const draggable = mouseEnabled && controller.enabled;
    // Re-run on every render so a heading mounted after data arrives becomes a
    // handle, but only assign when the value changes: resetting an active drag
    // source cancels the browser drag on dragstart's state update.
    for (const handle of handles) {
      if (handle.draggable !== draggable) handle.draggable = draggable;
    }
  });

  return (
    <div
      ref={blockRef}
      className={clsx(css.block, className)}
      data-sidebar-order-block={blockKey}
      data-sidebar-order-dragging={dragging || undefined}
      data-sidebar-order-drop={dropHalf ?? undefined}
      onDragStart={(event: DragEvent<HTMLDivElement>) => {
        if (!(event.target instanceof Element)) return;
        if (event.target.closest(ORDER_HANDLE_SELECTOR) === null) return;
        if (interactivePressRef.current || event.target.closest(INTERACTIVE_SELECTOR) !== null) {
          interactivePressRef.current = false;
          event.preventDefault();
          return;
        }
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("application/x-codexhost-sidebar-section", blockKey);
        event.dataTransfer.setData("text/plain", blockKey);
        controller.beginMouseDrag(blockKey);
      }}
      onDragEnd={() => {
        controller.end();
      }}
      onDragOver={(event) => {
        if (
          !controller.enabled ||
          controller.draggingKey === null ||
          controller.draggingKey === blockKey
        ) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = "move";
        controller.hover(
          blockKey,
          sidebarSectionDropHalf(event.currentTarget.getBoundingClientRect(), event.clientY),
        );
      }}
      onDragLeave={(event) => {
        if (
          event.relatedTarget instanceof Node &&
          event.currentTarget.contains(event.relatedTarget)
        ) {
          return;
        }
        controller.clearHover(blockKey);
      }}
      onDrop={(event) => {
        if (controller.draggingKey === null || controller.draggingKey === blockKey) return;
        event.preventDefault();
        event.stopPropagation();
        controller.drop(
          blockKey,
          sidebarSectionDropHalf(event.currentTarget.getBoundingClientRect(), event.clientY),
        );
      }}
      onPointerDown={touchDrag.handlers.onPointerDown}
      onPointerDownCapture={(event) => {
        interactivePressRef.current =
          event.target instanceof Element && event.target.closest(INTERACTIVE_SELECTOR) !== null;
      }}
      onLostPointerCapture={touchDrag.handlers.onLostPointerCapture}
      onClickCapture={(event) => {
        if (!touchDrag.consumeSuppressedClick()) return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onContextMenu={(event) => {
        if (touchDrag.suppressContextMenu()) event.preventDefault();
      }}
    >
      {children}
    </div>
  );
}
