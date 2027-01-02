/**
 * Which part of the page rides on the software keyboard for a focused field.
 * @module @deepseek-ai/dsh-client-web/src/native-keyboard/surface
 */

/** The content that moves with the keyboard while a field in it is focused. */
export interface KeyboardSurface {
  /**
   * - `hero`: centered in the space above the keyboard, so it travels half the distance.
   * - `static`: clear of the keyboard; only the resize has to wait until it is covered.
   */
  readonly kind: "conversation" | "group" | "hero" | "dialog" | "static";
  /** Moves with the keyboard. */
  readonly composer?: HTMLElement;
  /** Ends up at the same distance from the keyboard in both layouts; measured to get the travel. */
  readonly anchor?: HTMLElement;
  /** Scrolls above the composer, outside of it, and can drag the keyboard down. */
  readonly transcript?: HTMLElement;
}

export type KeyboardDismissRegion = Pick<DOMRectReadOnly, "x" | "y" | "width" | "height">;

/** The part of the transcript above the composer, even if it floats over the scroller. */
export function keyboardDismissRegion(
  surface: KeyboardSurface | null,
): KeyboardDismissRegion | null {
  if (!surface?.transcript?.isConnected) return null;
  const { x, y, width, bottom } = surface.transcript.getBoundingClientRect();
  const composerTop = surface.composer?.getBoundingClientRect().top ?? bottom;
  const height = Math.min(bottom, composerTop) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

/** A field above this share of the page is never covered by a keyboard. */
const CLEAR_OF_KEYBOARD = 0.4;
/** Dialogs docked to the bottom keep at most this distance to the screen edge. */
const DOCKED_DIALOG_GAP_PX = 64;

function conversationSurface(target: HTMLElement): KeyboardSurface | null | undefined {
  const content = target.closest<HTMLElement>("[data-conversation-content]");
  if (content === null) return undefined;
  const host = content.querySelector<HTMLElement>(":scope > [data-conversation-scroll-host]");
  const composer = target.closest<HTMLElement>("[data-composer-seat]");
  // Fields inside the transcript (editing a sent message) scroll with it.
  if (host === null || composer === null) return null;
  const anchor = target.closest<HTMLElement>("[data-composer-card]") ?? target;
  if (content.dataset.contentPhase === "hero") return { kind: "hero", composer: host, anchor };
  const transcript = host.querySelector<HTMLElement>("[data-conversation-scroll]");
  // Without its own scroller the transcript would be dragged along with the composer.
  return transcript === null ? null : { kind: "conversation", composer, anchor, transcript };
}

function groupSurface(target: HTMLElement): KeyboardSurface | null | undefined {
  const page = target.closest<HTMLElement>("[data-group-chat-page]");
  if (page === null) return undefined;
  const transcript = page.querySelector<HTMLElement>("[data-group-timeline-scroll]");
  const frame = transcript?.closest("[data-group-virtualized]");
  if (transcript === null || frame == null || frame.contains(target)) return null;
  for (const sibling of frame.parentElement?.children ?? []) {
    if (sibling instanceof HTMLElement && sibling.contains(target)) {
      return { kind: "group", composer: sibling, anchor: target, transcript };
    }
  }
  return null;
}

function dialogSurface(target: HTMLElement, viewportHeight: number): KeyboardSurface | null {
  const dialog = target.closest<HTMLElement>('[role="dialog"][aria-modal="true"]');
  if (dialog === null) return null;
  const rect = dialog.getBoundingClientRect();
  const docked = viewportHeight - rect.bottom <= DOCKED_DIALOG_GAP_PX;
  // A taller dialog shrinks above the keyboard, so there is no single distance to travel.
  const fits = rect.height <= viewportHeight * CLEAR_OF_KEYBOARD;
  return docked && fits ? { kind: "dialog", composer: dialog, anchor: dialog } : null;
}

/**
 * Resolve how the page follows the keyboard for `target`.
 * @returns null when it cannot, and the shell should resize the page along with the keyboard.
 */
export function resolveKeyboardSurface(
  target: EventTarget | null,
  viewportHeight: number,
): KeyboardSurface | null {
  if (!(target instanceof HTMLElement)) return null;
  // The terminal tracks the visual viewport itself.
  if (target.closest("[data-sidebar-terminal]") !== null) return null;
  for (const resolve of [conversationSurface, groupSurface]) {
    const surface = resolve(target);
    if (surface !== undefined) return surface;
  }
  const dialog = dialogSurface(target, viewportHeight);
  if (dialog !== null) return dialog;
  return target.getBoundingClientRect().bottom <= viewportHeight * CLEAR_OF_KEYBOARD
    ? { kind: "static" }
    : null;
}

/** Controls hanging over the transcript's lower half (back to bottom, pending cards). */
export function floatingControls(transcript: HTMLElement): HTMLElement[] {
  const frame = transcript.closest("[data-chat-virtualized], [data-group-virtualized]");
  const { top, height } = transcript.getBoundingClientRect();
  return Array.from(frame?.children ?? []).filter(
    (child): child is HTMLElement =>
      child instanceof HTMLElement &&
      !child.contains(transcript) &&
      child.getBoundingClientRect().top > top + height / 2,
  );
}

/** The child that carries the transcript's height. */
export function tallestChild(scroller: HTMLElement): HTMLElement | null {
  let tallest: HTMLElement | null = null;
  for (const child of scroller.children) {
    if (child instanceof HTMLElement && child.offsetHeight > (tallest?.offsetHeight ?? 0)) {
      tallest = child;
    }
  }
  return tallest;
}
