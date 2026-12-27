import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import {
  createShellResizeDeferrer,
  isShellResizing,
  SHELL_APP_SELECTOR,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ConversationWidthControlsProps } from "../contract/slots.ts";
import { forwardConversationWheel } from "./conversation-scrollport.ts";
import css from "./ConversationRoot.module.css";

/** localStorage key for the dragged transcript width preference (px). */
const WIDTH_PREF_KEY = "dsh.conversation.contentWidth";
/** Floor for a dragged content width; matches the layout center-column minimum. */
const CONTENT_MIN = 640;
/** Horizontal room reserved for both handles and their safe edge zones. */
const CONTENT_EDGE_BUDGET = 176;

let lastObservedColumnWidth: number | null = null;

/** Read a valid persisted width preference, or null when absent or corrupt. */
function readWidthPreference(): number | null {
  const raw = localStorage.getItem(WIDTH_PREF_KEY);
  if (raw === null) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** Resolve the width displayed for one measured Conversation column. */
function resolveContentWidth(columnWidth: number, preference: number | null): number {
  const max = Math.max(CONTENT_MIN, columnWidth - CONTENT_EDGE_BUDGET);
  if (preference !== null) return Math.min(Math.max(preference, CONTENT_MIN), max);
  return Math.max(CONTENT_MIN, Math.min(columnWidth * 0.72, 768));
}

/** One pointer-captured transcript width handle. */
function WidthHandle(props: {
  side: "left" | "right";
  onStart: () => number;
  onDrag: (width: number) => void;
  onCommit: (width: number) => void;
  onEnd: () => void;
}) {
  const dragging = useRef(false);
  const pointerId = useRef<number | null>(null);
  const handleEl = useRef<HTMLDivElement | null>(null);
  const base = useRef(0);
  const origin = useRef(0);
  const latest = useRef(0);
  const handleTop = useRef(0);
  const scale = useRef(1);
  const lastPointerY = useRef<string | null>(null);
  const callbacks = useRef(props);
  callbacks.current = props;

  const outwardWidth = () => {
    const dx = (latest.current - origin.current) / scale.current;
    const outward = callbacks.current.side === "right" ? dx : -dx;
    return base.current + outward * 2;
  };
  const cancelDrag = useCallback(() => {
    if (!dragging.current) return;
    dragging.current = false;
    const activePointerId = pointerId.current;
    pointerId.current = null;
    lastPointerY.current = null;
    const el = handleEl.current;
    handleEl.current = null;
    if (el !== null) {
      el.toggleAttribute("data-dragging", false);
      if (activePointerId !== null && el.hasPointerCapture(activePointerId)) {
        el.releasePointerCapture(activePointerId);
      }
    }
    callbacks.current.onEnd();
  }, []);
  useEffect(() => cancelDrag, [cancelDrag]);

  const onMouseDown = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    if (event.button === 0) event.preventDefault();
  }, []);
  const onPointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || dragging.current) return;
    event.preventDefault();
    const target = event.currentTarget;
    const box = target.getBoundingClientRect();
    const offsetHeight = target.offsetHeight;
    const nextScale = offsetHeight > 0 ? box.height / offsetHeight : 1;
    scale.current = nextScale > 0 && Number.isFinite(nextScale) ? nextScale : 1;
    handleTop.current = box.top;
    lastPointerY.current = null;
    target.setPointerCapture(event.pointerId);
    handleEl.current = target;
    pointerId.current = event.pointerId;
    origin.current = event.clientX;
    latest.current = event.clientX;
    base.current = callbacks.current.onStart();
    dragging.current = true;
    target.toggleAttribute("data-dragging", true);
  }, []);
  const onPointerMove = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging.current || pointerId.current !== event.pointerId) return;
    const target = event.currentTarget;
    if (!target.hasPointerCapture(event.pointerId)) return;
    const nextPointerY = `${Math.round((event.clientY - handleTop.current) / scale.current)}px`;
    if (lastPointerY.current !== nextPointerY) {
      lastPointerY.current = nextPointerY;
      target.style.setProperty("--dsh-width-handle-pointer-y", nextPointerY);
    }
    latest.current = event.clientX;
    callbacks.current.onDrag(outwardWidth());
  }, []);
  const onPointerUp = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging.current || pointerId.current !== event.pointerId) return;
    const target = event.currentTarget;
    if (!target.hasPointerCapture(event.pointerId)) return;
    dragging.current = false;
    pointerId.current = null;
    handleEl.current = null;
    lastPointerY.current = null;
    target.toggleAttribute("data-dragging", false);
    target.releasePointerCapture(event.pointerId);
    latest.current = event.clientX;
    // A press-only gesture must not overwrite a wider preference with its window-clamped display value.
    if (latest.current !== origin.current) callbacks.current.onCommit(outwardWidth());
    callbacks.current.onEnd();
  }, []);
  const onPointerCancel = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!dragging.current || pointerId.current !== event.pointerId) return;
      // Cancellation abandons persistence and restores the saved width through onEnd.
      cancelDrag();
    },
    [cancelDrag],
  );
  const onWheel = useCallback((event: React.WheelEvent<HTMLDivElement>) => {
    if (event.ctrlKey || event.deltaY === 0) return;
    forwardConversationWheel(event.currentTarget, event.nativeEvent);
  }, []);

  return (
    <div
      className={css.widthHandle}
      data-side={props.side}
      data-width-handle={props.side}
      onMouseDown={onMouseDown}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onLostPointerCapture={onPointerCancel}
      onWheel={onWheel}
    />
  );
}

/** Write `--dsh-conversation-column-width` and `--dsh-chat-user-width` onto the Conversation body. */
export function publishConversationWidths(body: HTMLDivElement, column = body.offsetWidth): void {
  if (column <= 0) return;
  lastObservedColumnWidth = column;
  // The axis registers these inputs without inheritance, so they belong on the body that derives from them.
  const nextColumn = `${column}px`;
  if (body.style.getPropertyValue("--dsh-conversation-column-width") !== nextColumn) {
    body.style.setProperty("--dsh-conversation-column-width", nextColumn);
  }
  const preference = readWidthPreference();
  if (preference === null) {
    if (body.style.getPropertyValue("--dsh-chat-user-width") !== "") {
      body.style.removeProperty("--dsh-chat-user-width");
    }
  } else {
    const nextUser = `${resolveContentWidth(column, preference)}px`;
    if (body.style.getPropertyValue("--dsh-chat-user-width") !== nextUser) {
      body.style.setProperty("--dsh-chat-user-width", nextUser);
    }
  }
}

/**
 * Seed cached width CSS variables on mount when ResizeObserver is available to
 * correct any later width drift, returning true when the cache avoided a
 * synchronous `offsetWidth` read.
 */
export function applyInitialConversationWidths(body: HTMLDivElement | null): boolean {
  if (body === null || lastObservedColumnWidth === null || typeof ResizeObserver === "undefined") {
    return false;
  }
  publishConversationWidths(body, lastObservedColumnWidth);
  return true;
}

/**
 * Install the main Conversation width axis and render its drag handles.
 * @param props - Mounted Conversation body and current presentation phase.
 * @returns two active-phase width handles, or no controls outside the active phase.
 */
export function ConversationWidthControls({
  container,
  containerRef,
  phase,
}: ConversationWidthControlsProps) {
  const probeRef = useRef<HTMLSpanElement | null>(null);
  const resolveBody = useCallback((): HTMLDivElement | null => {
    if (container !== null) return container;
    if (containerRef?.current !== null && containerRef?.current !== undefined) {
      return containerRef.current;
    }
    const parent = probeRef.current?.parentElement;
    return parent instanceof HTMLDivElement ? parent : null;
  }, [container, containerRef]);

  const publishWidths = useCallback((body: HTMLDivElement, column: number): void => {
    publishConversationWidths(body, column);
  }, []);

  useLayoutEffect(() => {
    const body = resolveBody();
    if (body === null) return;
    let lastResolvedWidth: number | null = null;
    let pendingColumnWidth: number | null = null;
    const apply = (column: number, fromSettle: boolean): void => {
      if (column <= 0) return;
      if (!fromSettle && isShellResizing(body)) {
        const resolved = Math.round(resolveContentWidth(column, readWidthPreference()));
        if (lastResolvedWidth !== null && resolved === lastResolvedWidth) {
          pendingColumnWidth = column;
          shellDeferrer.defer();
          return;
        }
        lastResolvedWidth = resolved;
        pendingColumnWidth = null;
        publishWidths(body, column);
        return;
      }
      lastResolvedWidth = Math.round(resolveContentWidth(column, readWidthPreference()));
      pendingColumnWidth = null;
      publishWidths(body, column);
    };
    const shellDeferrer = createShellResizeDeferrer(body, () => {
      if (pendingColumnWidth !== null) {
        apply(pendingColumnWidth, true);
      }
    });
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const sizes = entry.borderBoxSize;
        if (sizes !== undefined && sizes.length > 0) {
          for (const size of sizes) apply(Math.round(size.inlineSize), false);
        } else {
          apply(body.offsetWidth, false);
        }
      }
    });
    observer.observe(body, { box: "border-box" });
    if (
      body.style.getPropertyValue("--dsh-conversation-column-width") === "" &&
      !applyInitialConversationWidths(body)
    ) {
      apply(body.offsetWidth, true);
    }
    return () => {
      shellDeferrer.dispose();
      observer.disconnect();
    };
  }, [resolveBody, publishWidths]);

  const dragBodyWidthRef = useRef(0);
  const dragAppRootRef = useRef<Element | null>(null);
  const lastDragUserWidthRef = useRef<string | null>(null);

  const onStart = useCallback((): number => {
    const body = resolveBody();
    if (body === null) {
      dragBodyWidthRef.current = 0;
      dragAppRootRef.current = null;
      lastDragUserWidthRef.current = null;
      return 680;
    }
    const bodyWidth = body.offsetWidth;
    dragBodyWidthRef.current = bodyWidth;
    const appRoot = body.closest(SHELL_APP_SELECTOR);
    dragAppRootRef.current = appRoot;
    appRoot?.setAttribute("data-width-dragging", "");
    lastDragUserWidthRef.current = null;
    return resolveContentWidth(bodyWidth, readWidthPreference());
  }, [resolveBody]);
  const onDrag = useCallback(
    (width: number): void => {
      const body = resolveBody();
      if (body === null) return;
      const bodyWidth = dragBodyWidthRef.current;
      const nextUser = `${Math.round(resolveContentWidth(bodyWidth, width))}px`;
      if (lastDragUserWidthRef.current === nextUser) return;
      lastDragUserWidthRef.current = nextUser;
      if (body.style.getPropertyValue("--dsh-chat-user-width") !== nextUser) {
        body.style.setProperty("--dsh-chat-user-width", nextUser);
      }
    },
    [resolveBody],
  );
  const onCommit = useCallback(
    (width: number): void => {
      const body = resolveBody();
      if (body === null) return;
      const bodyWidth = dragBodyWidthRef.current || body.offsetWidth;
      localStorage.setItem(WIDTH_PREF_KEY, `${Math.round(resolveContentWidth(bodyWidth, width))}`);
    },
    [resolveBody],
  );
  const onEnd = useCallback((): void => {
    const body = resolveBody();
    const appRoot = dragAppRootRef.current;
    dragAppRootRef.current = null;
    dragBodyWidthRef.current = 0;
    lastDragUserWidthRef.current = null;
    if (body !== null) publishWidths(body, body.offsetWidth);
    appRoot?.removeAttribute("data-width-dragging");
  }, [resolveBody, publishWidths]);

  const probe = container === null ? <span ref={probeRef} hidden /> : null;
  if (phase !== "active" || (container === null && containerRef === undefined)) return probe;
  return (
    <>
      {probe}
      {(["left", "right"] as const).map((side) => (
        <WidthHandle
          key={side}
          side={side}
          onStart={onStart}
          onDrag={onDrag}
          onCommit={onCommit}
          onEnd={onEnd}
        />
      ))}
    </>
  );
}
