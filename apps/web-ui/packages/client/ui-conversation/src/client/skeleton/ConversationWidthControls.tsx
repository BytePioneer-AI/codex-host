import { useCallback, useLayoutEffect, useRef } from "react";
import { createShellResizeDeferrer, isShellResizing } from "@deepseek-ai/dsh-client-ui-primitives";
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
  const base = useRef(0);
  const origin = useRef(0);
  const latest = useRef(0);
  const frame = useRef<number | null>(null);
  const callbacks = useRef(props);
  callbacks.current = props;

  const outwardWidth = () => {
    const dx = latest.current - origin.current;
    const outward = callbacks.current.side === "right" ? dx : -dx;
    return base.current + outward * 2;
  };
  const cancelFrame = () => {
    if (frame.current !== null) {
      cancelAnimationFrame(frame.current);
      frame.current = null;
    }
  };
  const onPointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    origin.current = event.clientX;
    latest.current = event.clientX;
    base.current = callbacks.current.onStart();
    dragging.current = true;
    event.currentTarget.toggleAttribute("data-dragging", true);
  }, []);
  const onPointerMove = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging.current) return;
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const box = event.currentTarget.getBoundingClientRect();
    event.currentTarget.style.setProperty(
      "--dsh-width-handle-pointer-y",
      `${event.clientY - box.top}px`,
    );
    latest.current = event.clientX;
    frame.current ??= requestAnimationFrame(() => {
      frame.current = null;
      callbacks.current.onDrag(outwardWidth());
    });
  }, []);
  const onPointerUp = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging.current) return;
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    dragging.current = false;
    event.currentTarget.toggleAttribute("data-dragging", false);
    event.currentTarget.releasePointerCapture(event.pointerId);
    cancelFrame();
    latest.current = event.clientX;
    // A press-only gesture must not overwrite a wider preference with its window-clamped display value.
    if (latest.current !== origin.current) callbacks.current.onCommit(outwardWidth());
    callbacks.current.onEnd();
  }, []);
  const onPointerCancel = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging.current) return;
    dragging.current = false;
    event.currentTarget.toggleAttribute("data-dragging", false);
    // Cancellation abandons persistence and restores the saved width through onEnd.
    cancelFrame();
    callbacks.current.onEnd();
  }, []);
  const onWheel = useCallback((event: React.WheelEvent<HTMLDivElement>) => {
    if (event.ctrlKey || event.deltaY === 0) return;
    forwardConversationWheel(event.currentTarget, event.nativeEvent);
  }, []);

  return (
    <div
      className={css.widthHandle}
      data-side={props.side}
      data-width-handle={props.side}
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

  const onStart = useCallback((): number => {
    const body = resolveBody();
    if (body === null) return 680;
    return resolveContentWidth(body.offsetWidth, readWidthPreference());
  }, [resolveBody]);
  const onDrag = useCallback(
    (width: number): void => {
      const body = resolveBody();
      if (body === null) return;
      body.style.setProperty(
        "--dsh-chat-user-width",
        `${resolveContentWidth(body.offsetWidth, width)}px`,
      );
    },
    [resolveBody],
  );
  const onCommit = useCallback(
    (width: number): void => {
      const body = resolveBody();
      if (body === null) return;
      localStorage.setItem(WIDTH_PREF_KEY, `${resolveContentWidth(body.offsetWidth, width)}`);
    },
    [resolveBody],
  );
  const onEnd = useCallback((): void => {
    const body = resolveBody();
    if (body !== null) publishWidths(body, body.offsetWidth);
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
