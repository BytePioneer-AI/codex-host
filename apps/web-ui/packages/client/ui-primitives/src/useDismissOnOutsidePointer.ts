/**
 * Outside-pointer dismissal for trigger-owned popovers (jobs list, Cordis
 * panel): while the surface is open, a pointerdown outside the root closes it.
 */
import { useEffect } from "react";
import type { RefObject } from "react";
import { useBackDismiss } from "./useModalLayer.ts";

function eventTargetsNode(event: Event, node: Node | null | undefined): boolean {
  if (node == null) return false;
  const path = typeof event.composedPath === "function" ? event.composedPath() : [];
  if (path.includes(node)) return true;
  return event.target instanceof Node && node.contains(event.target);
}

/**
 * Close an open popover when a pointerdown lands outside its root element.
 * @param root - element containing both the trigger and the open surface.
 * @param open - whether the surface is mounted and showing; false detaches the listener.
 * @param setOpen - state setter invoked with false on an outside pointerdown.
 * @param portal - surface portaled outside the root (a `document.body` dialog)
 * that also counts as inside; omit when the root contains the whole popover.
 * @param backDismiss - register for mobile back unless the owner registers its own layers.
 * @returns a signal for surfaces that become visible after registration.
 */
export function useDismissOnOutsidePointer(
  root: RefObject<HTMLElement | null>,
  open: boolean,
  setOpen: (open: boolean) => void,
  portal?: RefObject<HTMLElement | null>,
  backDismiss = true,
): () => void {
  const notifyOpen = useBackDismiss(portal ?? root, open && backDismiss, () => setOpen(false));
  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: PointerEvent): void => {
      if (!eventTargetsNode(event, root.current) && !eventTargetsNode(event, portal?.current)) {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
    };
  }, [root, open, setOpen, portal]);
  return notifyOpen;
}
