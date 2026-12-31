import { normalizedScrollMetrics } from "./scroll-metrics.ts";

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return (
    target.closest(
      'input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="textbox"]',
    ) !== null
  );
}

/** True when a nested scrollable element inside `stopAt` can still consume vertical motion. */
export function innerScrollerCanConsumeVertical(
  target: EventTarget | null,
  stopAt: HTMLElement,
  direction: "up" | "down",
): boolean {
  if (!(target instanceof Element)) return false;
  let node: Element | null = target;
  while (node !== null && node !== stopAt) {
    if (node instanceof HTMLElement && typeof getComputedStyle === "function") {
      const overflowY = getComputedStyle(node).overflowY;
      if (overflowY === "auto" || overflowY === "scroll") {
        const metrics = normalizedScrollMetrics(node);
        const remaining = direction === "up" ? metrics.distanceFromTop : metrics.distanceFromBottom;
        if (metrics.floor > 0.5 && remaining > 0.5) return true;
      }
    }
    node = node.parentElement;
  }
  return false;
}

/** Release transcript follow before a command or its process group grows. */
export function listenForCommandOpen(el: HTMLElement, release: () => void) {
  const onOpen = (event: Event) => {
    if (!(event.target instanceof Element)) return;
    // Native group buttons emit click for keyboard activation. Shell rows handle keydown directly.
    if (
      event.type === "click" &&
      event.target.closest('button[data-process-activity][aria-expanded="false"]')
    ) {
      release();
      return;
    }
    if (event instanceof KeyboardEvent && event.key !== "Enter" && event.key !== " ") return;
    if (event.target.closest('[data-sample="bash"][aria-expanded="false"]')) release();
  };
  el.addEventListener("click", onOpen, true);
  el.addEventListener("keydown", onOpen, true);
  return () => {
    el.removeEventListener("click", onOpen, true);
    el.removeEventListener("keydown", onOpen, true);
  };
}
