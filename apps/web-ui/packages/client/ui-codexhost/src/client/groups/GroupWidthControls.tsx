/**
 * Symmetric drag handles that adjust the Group Chat content column width,
 * sharing the exact `dsh.conversation.contentWidth` preference and geometry
 * used by the main Conversation page (`ConversationWidthControls`).
 */
import {
  useCallback,
  useLayoutEffect,
  useRef,
  type PointerEvent,
  type RefObject,
  type WheelEvent,
} from "react";
import css from "./GroupChatPage.module.css";

/** Shared localStorage key with main Conversation width controls (px). */
export const GROUP_WIDTH_PREF_KEY = "dsh.conversation.contentWidth";
const CONTENT_MIN = 640;
const CONTENT_EDGE_BUDGET = 176;
const WHEEL_DELTA_LINE = 1;
const WHEEL_DELTA_PAGE = 2;
const FALLBACK_WHEEL_LINE_PX = 16;

let lastObservedColumnWidth: number | null = null;

function applyGroupPageWidths(target: HTMLElement, column: number): void {
  if (column <= 0) return;
  lastObservedColumnWidth = column;
  const nextColumn = `${column}px`;
  if (target.style.getPropertyValue("--dsh-conversation-column-width") !== nextColumn) {
    target.style.setProperty("--dsh-conversation-column-width", nextColumn);
  }
  const preference = readWidthPreference();
  if (preference === null) {
    if (target.style.getPropertyValue("--dsh-chat-user-width") !== "") {
      target.style.removeProperty("--dsh-chat-user-width");
    }
  } else {
    const nextUser = `${resolveGroupContentWidth(column, preference)}px`;
    if (target.style.getPropertyValue("--dsh-chat-user-width") !== nextUser) {
      target.style.setProperty("--dsh-chat-user-width", nextUser);
    }
  }
}

/** Seed cached width CSS variables on mount so remounted Group Chat avoids a second layout pass. */
export function applyInitialGroupPageWidths(widthHost: HTMLElement | null): void {
  if (widthHost === null || lastObservedColumnWidth === null) return;
  applyGroupPageWidths(widthHost, lastObservedColumnWidth);
}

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
  readonly container?: HTMLDivElement | null | undefined;
  readonly containerRef?: RefObject<HTMLDivElement | null> | undefined;
  readonly widthHostRef?: RefObject<HTMLDivElement | null> | undefined;
}

export function GroupWidthControls({
  container,
  containerRef,
  widthHostRef,
}: GroupWidthControlsProps) {
  const probeRef = useRef<HTMLSpanElement | null>(null);
  const resolveContainer = useCallback((): HTMLDivElement | null => {
    if (container !== null && container !== undefined) return container;
    if (containerRef?.current !== null && containerRef?.current !== undefined) {
      return containerRef.current;
    }
    const parent = probeRef.current?.parentElement;
    return parent instanceof HTMLDivElement ? parent : null;
  }, [container, containerRef]);

  const resolveWidthHost = useCallback(
    (el: HTMLDivElement): HTMLElement => {
      if (widthHostRef?.current !== null && widthHostRef?.current !== undefined) {
        return widthHostRef.current;
      }
      return el.closest<HTMLElement>("[data-group-width-host]") ?? el.parentElement ?? el;
    },
    [widthHostRef],
  );

  const publishWidths = useCallback(
    (el: HTMLDivElement, column = el.offsetWidth): void => {
      if (column <= 0) return;
      applyGroupPageWidths(resolveWidthHost(el), column);
    },
    [resolveWidthHost],
  );

  useLayoutEffect(() => {
    const el = resolveContainer();
    if (el === null) return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const sizes = entry.borderBoxSize;
        if (sizes !== undefined && sizes.length > 0) {
          for (const size of sizes) publishWidths(el, Math.round(size.inlineSize));
        } else {
          publishWidths(el, el.offsetWidth);
        }
      }
    });
    const onStorage = (event: StorageEvent): void => {
      if (event.key === null || event.key === GROUP_WIDTH_PREF_KEY) {
        publishWidths(el, el.offsetWidth);
      }
    };
    observer.observe(el, { box: "border-box" });
    window.addEventListener("storage", onStorage);
    publishWidths(el, el.offsetWidth);
    return () => {
      observer.disconnect();
      window.removeEventListener("storage", onStorage);
    };
  }, [resolveContainer, publishWidths]);

  const onStart = useCallback((): number => {
    const el = resolveContainer();
    if (el === null) return 680;
    return resolveGroupContentWidth(el.offsetWidth, readWidthPreference());
  }, [resolveContainer]);

  const onDrag = useCallback(
    (width: number): void => {
      const el = resolveContainer();
      if (el === null) return;
      const target = resolveWidthHost(el);
      const nextUser = `${resolveGroupContentWidth(el.offsetWidth, width)}px`;
      if (target.style.getPropertyValue("--dsh-chat-user-width") !== nextUser) {
        target.style.setProperty("--dsh-chat-user-width", nextUser);
      }
    },
    [resolveContainer, resolveWidthHost],
  );

  const onCommit = useCallback(
    (width: number): void => {
      const el = resolveContainer();
      if (el === null) return;
      writeWidthPreference(resolveGroupContentWidth(el.offsetWidth, width));
    },
    [resolveContainer],
  );

  const onEnd = useCallback((): void => {
    const el = resolveContainer();
    if (el !== null) publishWidths(el, el.offsetWidth);
  }, [resolveContainer, publishWidths]);

  const probe =
    container === null || container === undefined ? <span ref={probeRef} hidden /> : null;
  if ((container === null || container === undefined) && containerRef === undefined) return probe;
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
