/**
 * Symmetric drag handles that adjust the Group Chat content column width,
 * sharing the exact `dsh.conversation.contentWidth` preference and geometry
 * used by the main Conversation page (`ConversationWidthControls`).
 */
import { useCallback, useLayoutEffect, useRef, type PointerEvent, type WheelEvent } from "react";
import css from "./GroupChatPage.module.css";

/** Shared localStorage key with main Conversation width controls (px). */
export const GROUP_WIDTH_PREF_KEY = "dsh.conversation.contentWidth";
const CONTENT_MIN = 640;
const CONTENT_EDGE_BUDGET = 176;
const WHEEL_DELTA_LINE = 1;
const WHEEL_DELTA_PAGE = 2;
const FALLBACK_WHEEL_LINE_PX = 16;

function readWidthPreference(): number | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(GROUP_WIDTH_PREF_KEY);
    if (raw === null) return null;
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

function writeWidthPreference(width: number): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(GROUP_WIDTH_PREF_KEY, String(width));
  } catch {
    /* ignore private mode / storage quota errors */
  }
}

export function resolveGroupContentWidth(columnWidth: number, preference: number | null): number {
  const max = Math.max(CONTENT_MIN, columnWidth - CONTENT_EDGE_BUDGET);
  if (preference !== null) return Math.min(Math.max(preference, CONTENT_MIN), max);
  return Math.max(680, Math.min(columnWidth * 0.64, 920));
}

function wheelDeltaY(event: WheelEvent, scrollport: HTMLElement): number {
  if (event.deltaMode === WHEEL_DELTA_LINE) {
    const lineHeight = Number.parseFloat(getComputedStyle(scrollport).lineHeight);
    return event.deltaY * (Number.isFinite(lineHeight) ? lineHeight : FALLBACK_WHEEL_LINE_PX);
  }
  if (event.deltaMode === WHEEL_DELTA_PAGE) return event.deltaY * scrollport.clientHeight;
  return event.deltaY;
}

function WidthHandle(props: {
  readonly side: "left" | "right";
  readonly onStart: () => number;
  readonly onDrag: (width: number) => void;
  readonly onCommit: (width: number) => void;
  readonly onEnd: () => void;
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
  const onPointerDown = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    origin.current = event.clientX;
    latest.current = event.clientX;
    base.current = callbacks.current.onStart();
    dragging.current = true;
    event.currentTarget.toggleAttribute("data-dragging", true);
  }, []);
  const onPointerMove = useCallback((event: PointerEvent<HTMLDivElement>) => {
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
  const onPointerUp = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (!dragging.current) return;
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    dragging.current = false;
    event.currentTarget.toggleAttribute("data-dragging", false);
    event.currentTarget.releasePointerCapture(event.pointerId);
    cancelFrame();
    latest.current = event.clientX;
    if (latest.current !== origin.current) callbacks.current.onCommit(outwardWidth());
    callbacks.current.onEnd();
  }, []);
  const onPointerCancel = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (!dragging.current) return;
    dragging.current = false;
    event.currentTarget.toggleAttribute("data-dragging", false);
    cancelFrame();
    callbacks.current.onEnd();
  }, []);
  const onWheel = useCallback((event: WheelEvent<HTMLDivElement>) => {
    const body = event.currentTarget.parentElement;
    if (body === null) return;
    const scrollport = body.querySelector<HTMLElement>("[data-group-timeline-scroll]");
    if (scrollport === null || event.ctrlKey || event.deltaY === 0) return;
    scrollport.scrollBy({ top: wheelDeltaY(event, scrollport) });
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

export interface GroupWidthControlsProps {
  readonly container: HTMLDivElement | null;
}

export function GroupWidthControls({ container }: GroupWidthControlsProps) {
  const publishWidths = useCallback((el: HTMLDivElement): void => {
    const column = el.offsetWidth;
    if (column <= 0) return;
    const target = el.parentElement ?? el;
    target.style.setProperty("--dsh-conversation-column-width", `${column}px`);
    const preference = readWidthPreference();
    if (preference === null) target.style.removeProperty("--dsh-chat-user-width");
    else
      target.style.setProperty(
        "--dsh-chat-user-width",
        `${resolveGroupContentWidth(column, preference)}px`,
      );
  }, []);

  useLayoutEffect(() => {
    if (container === null) return;
    const observer = new ResizeObserver(() => {
      publishWidths(container);
    });
    const onStorage = (event: StorageEvent): void => {
      if (event.key === null || event.key === GROUP_WIDTH_PREF_KEY) {
        publishWidths(container);
      }
    };
    observer.observe(container);
    window.addEventListener("storage", onStorage);
    publishWidths(container);
    return () => {
      observer.disconnect();
      window.removeEventListener("storage", onStorage);
    };
  }, [container, publishWidths]);

  const onStart = useCallback((): number => {
    if (container === null) return 680;
    return resolveGroupContentWidth(container.offsetWidth, readWidthPreference());
  }, [container]);

  const onDrag = useCallback(
    (width: number): void => {
      if (container === null) return;
      const target = container.parentElement ?? container;
      target.style.setProperty(
        "--dsh-chat-user-width",
        `${resolveGroupContentWidth(container.offsetWidth, width)}px`,
      );
    },
    [container],
  );

  const onCommit = useCallback(
    (width: number): void => {
      if (container === null) return;
      writeWidthPreference(resolveGroupContentWidth(container.offsetWidth, width));
    },
    [container],
  );

  const onEnd = useCallback((): void => {
    if (container !== null) publishWidths(container);
  }, [container, publishWidths]);

  if (container === null) return null;
  return (["left", "right"] as const).map((side) => (
    <WidthHandle
      key={side}
      side={side}
      onStart={onStart}
      onDrag={onDrag}
      onCommit={onCommit}
      onEnd={onEnd}
    />
  ));
}
