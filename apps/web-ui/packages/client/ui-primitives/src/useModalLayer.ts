/** Shared modal keyboard ownership and focus lifetime. */
import { useCallback, useLayoutEffect, useRef } from "react";
import type { RefObject } from "react";
import { observeComposition } from "./keyboard-composition.ts";
import { focusWithoutRing } from "./focus.ts";

/** Dialog and menu elements whose document order determines foreground shortcut ownership. */
export const modalSelector = '[role="dialog"][aria-modal="true"], [role="menu"], [data-menu-popup]';

function isModalShown(element: HTMLElement): boolean {
  if (element.closest("[hidden], [inert]") !== null) return false;
  if (element.hasAttribute("popover")) {
    try {
      if (!element.matches(":popover-open")) return false;
    } catch {
      // Browsers without Popover API support cannot have an open native popover.
      return false;
    }
  }
  const view = element.ownerDocument.defaultView;
  if (view !== null) {
    for (
      let current: HTMLElement | null = element;
      current !== null;
      current = current.parentElement
    ) {
      const style = view.getComputedStyle(current);
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        style.visibility === "collapse"
      )
        return false;
    }
  }
  return element.checkVisibility?.() ?? element.getClientRects().length > 0;
}

/**
 * Return shown modal elements in document order, optionally filtering a cached candidate list.
 * @param document - product document whose modals own keyboard input.
 * @param candidates - live query result or a cached list revalidated by the caller.
 */
export function foregroundModals(
  document: Document,
  candidates: Iterable<HTMLElement> = document.querySelectorAll<HTMLElement>(modalSelector),
): HTMLElement[] {
  return [...candidates].filter(isModalShown);
}

/** Return the shown modal that currently owns foreground keyboard input. */
export function topModal(document: Document): HTMLElement | undefined {
  return foregroundModals(document).at(-1);
}

const layers = new WeakMap<Document, { element: HTMLElement; close: () => void }[]>();

type BackLayer = { element: HTMLElement; close: () => void; kind: "overlay" | "drawer" };

const backLayers = new WeakMap<Document, BackLayer[]>();

const backLayerOpenListeners = new WeakMap<Document, Set<() => void>>();

function notifyBackLayerOpen(layer: BackLayer): void {
  const document = layer.element.ownerDocument;
  const stack = backLayers.get(document);
  const listeners = backLayerOpenListeners.get(document);
  if (listeners?.size && stack?.includes(layer) && isModalShown(layer.element)) {
    listeners.forEach((listener) => listener());
  }
}

/** Notify the history guard when an open layer becomes available to dismiss. */
export function subscribeBackLayerOpen(document: Document, listener: () => void): () => void {
  const listeners = backLayerOpenListeners.get(document) ?? new Set<() => void>();
  backLayerOpenListeners.set(document, listeners);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) backLayerOpenListeners.delete(document);
  };
}

/** Dismiss the most recently opened visible layer of this kind. */
export function dismissBackLayer(document: Document, kind: "overlay" | "drawer"): boolean {
  const layer = backLayers
    .get(document)
    ?.findLast((entry) => entry.kind === kind && isModalShown(entry.element));
  if (layer === undefined) return false;
  layer.close();
  return true;
}

/**
 * Register a close action without changing focus, Escape handling, or browser history.
 * @returns a signal for owners that make the layer visible after registration.
 */
export function useBackDismiss(
  ref: RefObject<HTMLElement | null>,
  open: boolean,
  onClose: () => void,
  kind: "overlay" | "drawer" = "overlay",
): () => void {
  const close = useRef(onClose);
  close.current = onClose;
  const notifyOpenRef = useRef<() => void>(() => {});
  const notifyOpen = useCallback(() => notifyOpenRef.current(), []);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!open || element === null) return;
    const document = element.ownerDocument;
    const stack = backLayers.get(document) ?? [];
    backLayers.set(document, stack);
    const layer: BackLayer = { element, close: () => close.current(), kind };
    stack.push(layer);
    const notify = (): void => notifyBackLayerOpen(layer);
    notifyOpenRef.current = notify;
    // Layout effects can finish positioning the surface later in the same commit.
    queueMicrotask(notify);
    return () => {
      if (notifyOpenRef.current === notify) notifyOpenRef.current = () => {};
      stack.splice(stack.indexOf(layer), 1);
      if (stack.length === 0) backLayers.delete(document);
    };
  }, [ref, open, kind]);
  return notifyOpen;
}

/**
 * Request closure of the foreground registered modal using its current onClose callback.
 * A newer menu or unregistered dialog blocks dismissal of the modal behind it.
 * The registered layer is resolved from the shown foreground element, so a hidden
 * layer (e.g. a drawer fading out) does not swallow the close command.
 * @param document - product document whose modal owns the close command.
 */
export function closeTopModal(document: Document): void {
  const foreground = topModal(document);
  if (foreground === undefined) return;
  const stack = layers.get(document);
  if (stack === undefined) return;
  const layer = [...stack].reverse().find((entry) => entry.element === foreground);
  layer?.close();
}
/**
 * Whether an anchor belongs behind the current shown modal and must yield keyboard input.
 * Hidden registered layers are ignored so a layer mid-dismiss does not block focus.
 * @param anchor - local control owning the input handler.
 * @returns true when another shown modal owns the foreground.
 */
export function isBehindModal(anchor: HTMLElement | null): boolean {
  if (anchor === null) return false;
  const stack = layers.get(anchor.ownerDocument);
  if (stack === undefined) return false;
  const top = [...stack].reverse().find((layer) => isModalShown(layer.element));
  return top !== undefined && !top.element.contains(anchor);
}

const focusable =
  'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex="0"]';

const textEntry = 'input, textarea, [contenteditable]:not([contenteditable="false"])';

function deepActiveElement(document: Document): Element | null {
  let active: Element | null = document.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  return active;
}

/** Runs a focus move now, or holds it until the layer has stopped moving. */
export type ModalFocusGate = (move: () => void) => void;

/**
 * Give only the top modal Escape and Tab ownership, then restore its previous focus.
 * Automatic entry and return focus omit outlines; keyboard traversal retains its indicators.
 * Controls mounted with the dialog use data-modal-autofocus for initial focus;
 * React autoFocus runs before this layer can capture the invoking control.
 * Local menus handle their Escape during capture before this bubble listener.
 * @param dialog - mounted dialog element.
 * @param open - whether this layer is active.
 * @param onClose - top-layer Escape or application close action.
 * @param backDismiss - whether mobile back treats this layer as an overlay.
 * @param focusGate - holds entry and return focus while the layer animates: `focus()` flushes
 *   styles and would stall the first frames. Tab still enters the layer meanwhile.
 */
export function useModalLayer(
  dialog: RefObject<HTMLElement | null>,
  open: boolean,
  onClose: () => void,
  backDismiss = true,
  focusGate?: ModalFocusGate,
): void {
  useBackDismiss(dialog, open && backDismiss, onClose);
  const close = useRef(onClose);
  close.current = onClose;
  const gate = useRef(focusGate);
  gate.current = focusGate;
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!open || element === null) return;
    const document = element.ownerDocument;
    const composition = observeComposition(document);
    const previous = deepActiveElement(document);
    const stack = layers.get(document) ?? [];
    layers.set(document, stack);
    const layer = {
      element,
      close: () => {
        close.current();
      },
    };
    stack.push(layer);
    const enter = () => {
      if (stack.at(-1) !== layer || element.contains(deepActiveElement(document))) return;
      focusWithoutRing(
        element.querySelector<HTMLElement>("[data-modal-autofocus]") ??
          element.querySelector<HTMLElement>(focusable) ??
          element,
      );
    };
    if (gate.current === undefined) enter();
    else {
      // The on-screen keyboard belongs to the field behind and leaves with its focus.
      if (previous instanceof HTMLElement && previous.matches(textEntry)) previous.blur();
      gate.current(enter);
    }
    const keydown = (event: KeyboardEvent): void => {
      const composing = composition.guards(event);
      if (
        stack.at(-1) !== layer ||
        event.defaultPrevented ||
        composing ||
        event.ctrlKey ||
        event.altKey ||
        event.metaKey
      )
        return;
      if (event.key === "Escape" && !event.shiftKey) {
        event.preventDefault();
        if (!event.repeat) close.current();
      }
      if (event.key !== "Tab") return;
      // Portaled menus own their traversal while they contain focus.
      const active = deepActiveElement(document);
      if (active?.closest('[role="menu"], [data-menu-popup]')) return;
      const items = [...element.querySelectorAll<HTMLElement>(focusable)].filter((item) => {
        if (item.closest("[inert], [hidden]")) return false;
        let current: HTMLElement | null = item;
        while (current !== null) {
          const style = window.getComputedStyle(current);
          if (style.display === "none" || style.visibility === "hidden") return false;
          if (current === element) break;
          current = current.parentElement;
        }
        return true;
      });
      const first = items[0] ?? element;
      const last = items.at(-1) ?? element;
      const atEdge = event.shiftKey ? active === first : active === last;
      if (active === element || !element.contains(active) || atEdge) {
        event.preventDefault();
        const target = event.shiftKey ? last : first;
        target.focus();
      }
    };
    document.addEventListener("keydown", keydown);
    return () => {
      composition.dispose();
      const wasTop = stack.at(-1) === layer;
      stack.splice(stack.indexOf(layer), 1);
      document.removeEventListener("keydown", keydown);
      if (stack.length === 0) layers.delete(document);
      if (wasTop) {
        const target =
          previous instanceof HTMLElement && previous.isConnected
            ? previous
            : stack.at(-1)?.element;
        if (target === undefined) return;
        if (gate.current === undefined) return focusWithoutRing(target);
        gate.current(() => {
          const active = deepActiveElement(document);
          const unclaimed = active === document.body || element.contains(active);
          if (unclaimed && target.isConnected) focusWithoutRing(target);
        });
      }
    };
  }, [dialog, open]);
}
