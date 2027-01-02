import { useRef, type HTMLAttributes } from "react";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { touchThreadItems } from "./touch-reorder-items.ts";
import type { StableRowDragContext, StableRowDragState } from "./use-stable-row-drag.ts";
import { shouldSuppressTouchDragClick, useTouchWorkspaceDrag } from "./use-touch-workspace-drag.ts";

const SESSION_ROW =
  '[data-thread-sortable="true"][data-thread-depth="0"][data-row-key^="session:"]';

function sessionRowAt(target: EventTarget | null, group: HTMLElement): HTMLElement | null {
  const row = target instanceof Element ? target.closest<HTMLElement>("[data-row-key]") : null;
  return row?.matches(SESSION_ROW) && row.closest("[data-sidebar-group]") === group ? row : null;
}

function sessionIdOf(row: HTMLElement): SessionId {
  return row.dataset.rowKey!.slice("session:".length) as SessionId;
}

/** Lets the row's hold open its menu, then transfers the same finger to local ordering. */
export function useTouchSessionReorder(context: StableRowDragContext) {
  const pressed = useRef<{ group: HTMLElement; source: StableRowDragState } | null>(null);

  const touch = useTouchWorkspaceDrag({
    enabled: true,
    callbacks: {
      items() {
        if (pressed.current === null) return null;
        const { group, source } = pressed.current;
        return touchThreadItems(
          source.sessionId,
          Array.from(group.querySelectorAll<HTMLElement>(SESSION_ROW)).filter(
            (row) => (row.dataset.threadPinned === "true") === source.pinned,
          ),
        );
      },
      start() {
        if (pressed.current === null) return;
        context.dropCommitted.current = false;
        context.sectionDrag.end();
        context.setDrag(pressed.current.source);
      },
      drop({ id, half }) {
        const source = pressed.current?.source;
        pressed.current = null;
        if (source === undefined) context.setDrag(null);
        else context.commitDrag(source, { id: id as SessionId, half });
      },
      cancel() {
        pressed.current = null;
        context.setDrag(null);
      },
    },
  });

  const handlers = (accountKey: string): HTMLAttributes<HTMLDivElement> => ({
    onPointerDownCapture(event) {
      if (event.pointerType !== "touch" || !event.isPrimary || event.button !== 0) return;
      const row = sessionRowAt(event.target, event.currentTarget);
      if (row === null) return;
      pressed.current = {
        group: event.currentTarget,
        source: {
          accountKey,
          sessionId: sessionIdOf(row),
          pinned: row.dataset.threadPinned === "true",
          over: null,
        },
      };
      touch.handlers.onPointerDown(event);
    },
    onLostPointerCapture(event) {
      if (event.target === event.currentTarget) touch.handlers.onLostPointerCapture(event);
    },
    onClickCapture(event) {
      if (
        sessionRowAt(event.target, event.currentTarget) !== null &&
        shouldSuppressTouchDragClick(event, touch.consumeSuppressedClick)
      ) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    onDragStartCapture(event) {
      if (touch.isTouchPress()) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
  });

  return { dragging: touch.dragging, handlers };
}
