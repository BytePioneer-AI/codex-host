import { useLayoutEffect, useRef, type DragEvent, type ReactNode } from "react";
import clsx from "clsx";
import type { SidebarSectionOrderController } from "./use-sidebar-section-order.ts";
import { shouldSuppressTouchDragClick, useTouchWorkspaceDrag } from "./use-touch-workspace-drag.ts";
import {
  ORDER_HANDLE_SELECTOR,
  sidebarSectionDropHalf,
  syncOrderHandleDraggable,
} from "./section-order.ts";
import css from "./SidebarSectionBlock.module.css";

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
  const { cancelDrag } = controller;
  const touchDrag = useTouchWorkspaceDrag({
    enabled: controller.enabled,
    canStart: (event) =>
      event.target instanceof Element && event.target.closest(ORDER_HANDLE_SELECTOR) !== null,
    callbacks: {
      start: () => controller.beginTouchDrag(blockKey),
      move: (clientX, clientY) => controller.moveTouchDrag(blockKey, clientX, clientY),
      finish: (clientX, clientY) => controller.finishTouchDrag(blockKey, clientX, clientY),
      cancel: () => cancelDrag(blockKey),
    },
  });
  const dragging = controller.draggingKey === blockKey;
  const dropHalf = controller.over?.key === blockKey ? controller.over.half : null;
  useLayoutEffect(() => () => cancelDrag(blockKey), [blockKey, cancelDrag]);
  useLayoutEffect(() => {
    const block = blockRef.current;
    if (block === null) return;
    const draggable = mouseEnabled && controller.enabled;
    const syncHandles = (): void => syncOrderHandleDraggable(block, draggable);
    syncHandles();
    // A child can mount its own handle later (for example after its own store
    // updates) without re-rendering this block, so keep watching the subtree.
    if (typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(syncHandles);
    observer.observe(block, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-sidebar-order-handle"],
    });
    return () => observer.disconnect();
  }, [controller.enabled, mouseEnabled]);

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
        cancelDrag(blockKey);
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
        if (!shouldSuppressTouchDragClick(event, touchDrag.consumeSuppressedClick)) return;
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
