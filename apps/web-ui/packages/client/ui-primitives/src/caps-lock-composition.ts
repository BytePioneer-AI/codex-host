/**
 * On macOS, switching to ABC with Caps Lock can commit the Pinyin preview
 * verbatim ("a" → "a g" → "ag y"). Only accept a sequence that grew one
 * letter per update. A typed space, selection or correction opts out.
 */
export function observeCapsLockComposition(root: HTMLElement) {
  if (!root.ownerDocument.defaultView?.navigator.platform.startsWith("Mac")) return;
  let letters: string | null = null;
  let preview = "";
  let switching = false;
  const reset = (): void => {
    letters = null;
    preview = "";
    switching = false;
  };
  const start = (): void => {
    reset();
    letters = "";
  };
  const update = ({ data }: CompositionEvent): void => {
    if (letters === null) return;
    const next = data.replaceAll(" ", "");
    if (
      switching ||
      !/^[a-z]+(?: [a-z]+)*$/u.test(data) ||
      next.length !== letters.length + 1 ||
      !next.startsWith(letters)
    ) {
      reset();
      return;
    }
    letters = next;
    preview = data;
  };
  const keydown = (event: KeyboardEvent): void => {
    if (event.code === "Space" || event.key === " ") reset();
    if (event.code === "CapsLock" && event.isComposing) switching = true;
  };

  root.addEventListener("compositionstart", start);
  root.addEventListener("compositionupdate", update);
  root.addEventListener("keydown", keydown);
  root.addEventListener("compositionend", reset);
  root.addEventListener("blur", reset);
  return {
    take(event: InputEvent): string | null {
      if (event.inputType !== "insertFromComposition") return null;
      const text = switching && event.isComposing && event.data === preview ? letters : null;
      reset();
      return text && text !== event.data && !event.dataTransfer ? text : null;
    },
    dispose(): void {
      root.removeEventListener("compositionstart", start);
      root.removeEventListener("compositionupdate", update);
      root.removeEventListener("keydown", keydown);
      root.removeEventListener("compositionend", reset);
      root.removeEventListener("blur", reset);
      reset();
    },
  };
}

/** Update only the just-inserted range, before React reads the native input event. */
export function bindCapsLockTextarea(field: HTMLTextAreaElement): () => void {
  const composition = observeCapsLockComposition(field);
  if (!composition) return () => {};
  const onInput = (event: Event): void => {
    if (!(event instanceof InputEvent)) return;
    const text = composition.take(event);
    if (!text || !event.data || field.selectionStart !== field.selectionEnd) return;
    const end = field.selectionEnd;
    const start = end - event.data.length;
    if (start < 0 || field.value.slice(start, end) !== event.data) return;
    field.setRangeText(text, start, end, "end");
  };
  field.addEventListener("input", onInput);
  return () => {
    field.removeEventListener("input", onInput);
    composition.dispose();
  };
}
