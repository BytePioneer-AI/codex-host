/** Keeps a mouse text selection dragged from the transcript selecting past the composer. */
import { resolveConversationScrollport } from "./conversation-scrollport.ts";

const SELECTION_DRAG = "data-selection-drag";

/**
 * Window events that end the press. Captured so a handler that stops
 * propagation cannot strand the mark. A native drag-and-drop must reach the
 * composer's drop targets, and a macOS Control-click may never deliver its
 * release once its context menu opens.
 */
const PRESS_ENDS = ["pointerup", "pointercancel", "dragstart", "contextmenu"] as const;

/**
 * Mark the conversation host while a primary mouse press that began in the
 * transcript is held. Whether the composer seat is sticky inside the host or
 * an absolute sibling over a virtualized inner scroller, the drag reaches it:
 * WebKit then collapses the page selection into the composer's editable and
 * focuses it, and selection autoscroll waits for the pointer to reach the
 * window's bottom edge. While the mark is set, CSS removes the seat's editable
 * fields from hit testing and `scroll-padding-bottom` on the active scrollport
 * starts native selection autoscroll at the composer's top edge.
 * @param host - the conversation scroll host holding the transcript and the seat.
 * @returns a cleanup that detaches the listeners and clears the mark.
 */
export function trackTranscriptSelectionDrag(host: HTMLElement): () => void {
  const view = host.ownerDocument.defaultView;
  if (view === null) return () => {};
  let paddedScrollport: HTMLElement | null = null;
  let savedScrollPaddingBottom = "";

  const clearScrollPadding = (): void => {
    if (paddedScrollport !== null) {
      if (savedScrollPaddingBottom === "") {
        paddedScrollport.style.removeProperty("scroll-padding-bottom");
      } else {
        paddedScrollport.style.scrollPaddingBottom = savedScrollPaddingBottom;
      }
      paddedScrollport = null;
      savedScrollPaddingBottom = "";
    }
  };

  const finish = (): void => {
    host.removeAttribute(SELECTION_DRAG);
    clearScrollPadding();
    for (const type of PRESS_ENDS) view.removeEventListener(type, finish, true);
    // Bubble phase on the window: only the window's own blur, not an element's
    // (the press itself blurs a focused composer).
    view.removeEventListener("blur", finish);
  };
  const start = (event: PointerEvent): void => {
    if (event.pointerType !== "mouse" || event.button !== 0) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target === null || target.closest("[data-composer-seat]") !== null) return;
    host.setAttribute(SELECTION_DRAG, "");
    const scrollport = resolveConversationScrollport(host);
    if (scrollport !== null && scrollport !== host) {
      clearScrollPadding();
      const composerHeight = host.style.getPropertyValue("--dsh-composer-height");
      if (composerHeight !== "") {
        paddedScrollport = scrollport;
        savedScrollPaddingBottom = scrollport.style.scrollPaddingBottom;
        scrollport.style.scrollPaddingBottom = composerHeight;
      }
    }
    for (const type of PRESS_ENDS) view.addEventListener(type, finish, true);
    view.addEventListener("blur", finish);
  };
  host.addEventListener("pointerdown", start, true);
  return () => {
    host.removeEventListener("pointerdown", start, true);
    finish();
  };
}
