/**
 * Marks transcript rows that lie near the visible conversation scrollport.
 * Wallpaper blur is styled only inside marked rows: while the filter stays
 * applied, WebKit retains the backing stores of backdrop-filter layers
 * composited during fast scrolling or streaming, so blur on the whole
 * transcript grows graphics memory with the rows scrolled past.
 */
import { useLayoutEffect, type RefObject } from "react";

const NEAR_VIEWPORT_ATTRIBUTE = "data-chat-near-viewport";
const DEFAULT_MARGIN_PX = 440;
const MIN_MARGIN_PX = 240;
const MAX_MARGIN_PX = 720;
const MARGIN_BUCKET_PX = 80;

/**
 * Compute a pixel vertical margin from the scrollport's height.
 * Never use `%` in `IntersectionObserver` `rootMargin`: per W3C spec, `%`
 * resolves against the root box's *width*, inflating vertical blur margins on
 * wide desktop windows.
 */
export function computeNearViewportMarginPx(clientHeight: number): number {
  if (!Number.isFinite(clientHeight) || clientHeight <= 0) {
    return DEFAULT_MARGIN_PX;
  }
  const raw = Math.ceil((clientHeight * 0.75) / MARGIN_BUCKET_PX) * MARGIN_BUCKET_PX;
  return Math.max(MIN_MARGIN_PX, Math.min(MAX_MARGIN_PX, raw));
}

interface ScrollportObserverEntry {
  marginPx: number;
  observer: IntersectionObserver;
  observedRows: WeakSet<Element>;
  observedCount: number;
}

/** One observer per conversation scrollport, shared by all of its mounted rows. */
const observers = new WeakMap<Element, ScrollportObserverEntry>();

function observerFor(scrollport: Element, marginPx: number): ScrollportObserverEntry {
  const existing = observers.get(scrollport);
  if (existing !== undefined && (existing.marginPx === marginPx || existing.observedCount > 0)) {
    return existing;
  }
  existing?.observer.disconnect();
  const observedRows = new WeakSet<Element>();
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!observedRows.has(entry.target)) continue;
        entry.target.toggleAttribute(NEAR_VIEWPORT_ATTRIBUTE, entry.isIntersecting);
      }
    },
    { root: scrollport, rootMargin: `${marginPx}px 0px` },
  );
  const created: ScrollportObserverEntry = { marginPx, observer, observedRows, observedCount: 0 };
  observers.set(scrollport, created);
  return created;
}

function isRowNearScrollport(row: Element, scrollport: Element, marginPx: number): boolean {
  const scrollHeight = scrollport.clientHeight;
  if (scrollHeight <= 0) {
    // Non-layout environments (e.g. JSDOM) report 0px; stay marked until IO reports.
    return true;
  }
  const scrollRect = scrollport.getBoundingClientRect();
  const rowRect = row.getBoundingClientRect();
  if (scrollRect.height <= 0 && rowRect.height <= 0) {
    return true;
  }
  return rowRect.bottom >= scrollRect.top - marginPx && rowRect.top <= scrollRect.bottom + marginPx;
}

/**
 * Keep the near-viewport mark on one mounted top-level row current.
 * Synchronously checks layout bounds before paint so visible rows render with
 * blur on their first frame (no flash) while offscreen rows never allocate
 * initial backdrop-filter backing stores. Unmounted or hidden row shells drop
 * the mark and skip observer registration.
 *
 * Process-group members carry no mark: their group is the row, and the
 * group's capped body would clip their own observation. A transcript outside
 * a shared conversation scrollport keeps every mounted row marked.
 * @param ref - the Node Seat or Group Seat element.
 * @param active - whether the Seat's content is currently mounted and visible.
 */
export function useNearViewport(ref: RefObject<Element | null>, active: boolean): void {
  useLayoutEffect(() => {
    const row = ref.current;
    if (row === null) return;
    if (!active || row.matches("[data-chat-flow-key] *")) {
      row.removeAttribute(NEAR_VIEWPORT_ATTRIBUTE);
      return;
    }
    const scrollport = row.closest("[data-conversation-scroll]");
    if (scrollport === null || typeof IntersectionObserver === "undefined") {
      row.setAttribute(NEAR_VIEWPORT_ATTRIBUTE, "");
      return;
    }
    const marginPx = computeNearViewportMarginPx(scrollport.clientHeight);
    const shared = observerFor(scrollport, marginPx);
    row.toggleAttribute(
      NEAR_VIEWPORT_ATTRIBUTE,
      isRowNearScrollport(row, scrollport, shared.marginPx),
    );
    shared.observedRows.add(row);
    shared.observedCount += 1;
    shared.observer.observe(row);
    return () => {
      shared.observedRows.delete(row);
      shared.observer.unobserve(row);
      shared.observedCount = Math.max(0, shared.observedCount - 1);
      row.removeAttribute(NEAR_VIEWPORT_ATTRIBUTE);
    };
  }, [ref, active]);
}
