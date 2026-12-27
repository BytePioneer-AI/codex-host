/**
 * Occurrence-scoped scrollport registry and wheel forwarding for ConversationContent.
 *
 * When an active view (such as virtualized ChatView) owns an inner scrollport
 * inside `.scrollBody`, `.scrollBody` becomes a non-scrolling layout host
 * (`[data-conversation-scroll-host]`) while the inner scroller holds
 * `[data-conversation-scroll]`. External siblings (composer seat, draft editor,
 * width handles, selection-drag tracker) resolve the active scrollport through
 * this helper so there is never more than one `[data-conversation-scroll]` per
 * primary conversation occurrence.
 */
import { createContext, useContext } from "react";
import type { ObservableSnapshot } from "@deepseek-ai/dsh-client-store";

export interface ConversationHostGeometry {
  readonly composerHeight: number;
  readonly viewportHeight: number;
  readonly headerInset: number;
}

export interface ConversationScrollHostHandle {
  readonly geometry: ObservableSnapshot<ConversationHostGeometry>;
  /**
   * Register (or clear) the active inner scrollport owned by the current view.
   * Passing a non-null element removes `[data-conversation-scroll]` from the
   * outer `.scrollBody` host; passing `null` restores it.
   */
  registerScrollport(
    scrollport: HTMLElement | null,
    onReaderIntent?: (deltaY: number) => void,
  ): void;
}

interface HostRecord {
  readonly host: HTMLElement;
  innerScrollport: HTMLElement | null;
  onReaderIntent: ((deltaY: number) => void) | null;
}

const HOST_SELECTOR = "[data-conversation-scroll-host]";
const CONTENT_SELECTOR = "[data-conversation-content]";
const SCROLL_ATTR = "data-conversation-scroll";
const WHEEL_DELTA_LINE = 1;
const WHEEL_DELTA_PAGE = 2;
const FALLBACK_WHEEL_LINE_PX = 16;

const hostRecords = new WeakMap<HTMLElement, HostRecord>();

export const ConversationScrollHostContext = createContext<ConversationScrollHostHandle | null>(
  null,
);

export function useConversationScrollHost(): ConversationScrollHostHandle | null {
  return useContext(ConversationScrollHostContext);
}

/** Bind or update the DOM record for one `.scrollBody` host element. */
export function registerConversationScrollHostElement(host: HTMLElement): HostRecord {
  let record = hostRecords.get(host);
  if (record === undefined) {
    record = { host, innerScrollport: null, onReaderIntent: null };
    hostRecords.set(host, record);
  }
  return record;
}

/** Update the active inner scrollport for a `.scrollBody` host and sync `[data-conversation-scroll]`. */
export function setConversationInnerScrollport(
  host: HTMLElement,
  scrollport: HTMLElement | null,
  onReaderIntent?: (deltaY: number) => void,
): void {
  const record = registerConversationScrollHostElement(host);
  record.innerScrollport = scrollport;
  record.onReaderIntent = scrollport !== null ? (onReaderIntent ?? null) : null;
  if (scrollport !== null) {
    host.removeAttribute(SCROLL_ATTR);
  } else {
    host.setAttribute(SCROLL_ATTR, "");
  }
}

function findHostElement(origin: Element | null): HTMLElement | null {
  if (origin === null) return null;
  const direct = origin.closest<HTMLElement>(HOST_SELECTOR);
  if (direct !== null) return direct;
  const content = origin.closest<HTMLElement>(CONTENT_SELECTOR);
  if (content !== null) {
    return (
      content.querySelector<HTMLElement>(`:scope > ${HOST_SELECTOR}`) ??
      content.querySelector<HTMLElement>(`:scope > [${SCROLL_ATTR}]`)
    );
  }
  return origin.closest<HTMLElement>(`[${SCROLL_ATTR}]`);
}

/**
 * Resolve the active scrollable transcript element for the Conversation
 * occurrence containing `origin`.
 */
export function resolveConversationScrollport(origin: Element | null): HTMLElement | null {
  const host = findHostElement(origin);
  if (host === null) return null;
  const record = hostRecords.get(host);
  if (record?.innerScrollport !== null && record?.innerScrollport !== undefined) {
    if (record.innerScrollport.isConnected) return record.innerScrollport;
  }
  if (host.hasAttribute(SCROLL_ATTR)) return host;
  return host.querySelector<HTMLElement>(`[${SCROLL_ATTR}]`) ?? host;
}

/** Convert a native or synthetic WheelEvent's vertical delta to scrollport pixels. */
export function wheelEventDeltaY(
  event: Pick<WheelEvent, "deltaY" | "deltaMode">,
  scrollport: HTMLElement,
): number {
  if (event.deltaMode === WHEEL_DELTA_LINE) {
    const lineHeight = Number.parseFloat(getComputedStyle(scrollport).lineHeight);
    return event.deltaY * (Number.isFinite(lineHeight) ? lineHeight : FALLBACK_WHEEL_LINE_PX);
  }
  if (event.deltaMode === WHEEL_DELTA_PAGE) {
    return event.deltaY * scrollport.clientHeight;
  }
  return event.deltaY;
}

/**
 * Forward vertical wheel motion from a sibling control (composer seat, draft
 * editor at edge, or width handle) to the active occurrence scrollport,
 * synchronously notifying reader intent before mutating `scrollTop`.
 */
export function forwardConversationWheel(
  origin: Element | null,
  event: Pick<WheelEvent, "deltaY" | "deltaMode">,
): boolean {
  const host = findHostElement(origin);
  if (host === null || event.deltaY === 0) return false;
  const record = hostRecords.get(host);
  const scrollport = resolveConversationScrollport(origin);
  if (scrollport === null) return false;
  const deltaY = wheelEventDeltaY(event, scrollport);
  if (deltaY === 0) return false;
  // Notify the active scroll controller BEFORE mutating scrollTop so upward
  // wheel over the composer or width handles releases streaming tail-follow at 0ms.
  record?.onReaderIntent?.(deltaY);
  scrollport.scrollTop += deltaY;
  return true;
}

/** True when `target` sits inside a scrollable descendant of `boundary` that can consume `deltaY`. */
export function canDescendantConsumeWheel(
  target: EventTarget | null,
  boundary: HTMLElement,
  deltaY: number,
): boolean {
  if (!(target instanceof Element) || deltaY === 0) return false;
  let cursor: Element | null = target;
  while (cursor !== null && cursor !== boundary) {
    if (cursor instanceof HTMLElement && cursor.scrollHeight > cursor.clientHeight + 1) {
      const overflowY = getComputedStyle(cursor).overflowY;
      if (overflowY === "auto" || overflowY === "scroll") {
        const atTop = cursor.scrollTop <= 0;
        const atEnd = cursor.scrollTop + cursor.clientHeight >= cursor.scrollHeight - 1;
        if ((deltaY < 0 && !atTop) || (deltaY > 0 && !atEnd)) {
          return true;
        }
      }
    }
    cursor = cursor.parentElement;
  }
  return false;
}
