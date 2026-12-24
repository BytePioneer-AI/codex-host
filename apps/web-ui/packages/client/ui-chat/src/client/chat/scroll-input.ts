export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return (
    target.closest(
      'input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="textbox"]',
    ) !== null
  );
}

/** Release transcript follow before the tool row grows, including keyboard activation. */
export function listenForCommandOpen(el: HTMLElement, release: () => void) {
  const onOpen = (event: Event) => {
    if (event instanceof KeyboardEvent && event.key !== "Enter" && event.key !== " ") return;
    if (
      event.target instanceof Element &&
      event.target.closest('[data-sample="bash"][aria-expanded="false"]')
    )
      release();
  };
  el.addEventListener("click", onOpen, true);
  el.addEventListener("keydown", onOpen, true);
  return () => {
    el.removeEventListener("click", onOpen, true);
    el.removeEventListener("keydown", onOpen, true);
  };
}
