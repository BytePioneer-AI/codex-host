import { useRef, type HTMLAttributes } from "react";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { StableRowDragContext, StableRowDragState } from "./use-stable-row-drag.ts";
import {
  shouldSuppressTouchDragClick,
  touchWorkspaceDropHalf,
  useTouchWorkspaceDrag,
} from "./use-touch-workspace-drag.ts";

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

  function targetAt(x: number, y: number): StableRowDragState["over"] {
    const current = pressed.current;
    if (current === null) return null;
    const row = sessionRowAt(document.elementFromPoint(x, y), current.group);
    if (row === null || (row.dataset.threadPinned === "true") !== current.source.pinned)
      return null;
    const id = sessionIdOf(row);
    return id === current.source.sessionId
      ? null
      : { id, half: touchWorkspaceDropHalf(row.getBoundingClientRect(), y) };
  }

  const touch = useTouchWorkspaceDrag({
    enabled: true,
    callbacks: {
      start() {
        if (pressed.current === null) return;
        context.dropCommitted.current = false;
        context.sectionDrag.end();
        context.setDrag(pressed.current.source);
      },
      move(x, y) {
        const over = targetAt(x, y);
        const source = pressed.current?.source;
        context.setDrag((current) => {
          if (
            current === null ||
            source === undefined ||
            current.sessionId !== source.sessionId ||
            current.accountKey !== source.accountKey ||
            (current.over?.id === over?.id && current.over?.half === over?.half)
          ) {
            return current;
          }
          return { ...current, over };
        });
        return over;
      },
      finish(x, y) {
        const over = targetAt(x, y);
        const current = pressed.current;
        pressed.current = null;
        if (current !== null && over !== null) context.commitDrag(current.source, over);
        else context.setDrag(null);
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
