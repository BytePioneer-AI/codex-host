import { observeCapsLockComposition } from "@deepseek-ai/dsh-client-ui-primitives";

/** Normalize only the just-committed preview before the view's MutationObserver
 * reads it. The native replacement range and the surrounding text stay intact. */
export function registerCapsLockComposition(root: HTMLElement): () => void {
  const composition = observeCapsLockComposition(root);
  if (!composition) return () => {};
  const onInput = (event: Event) => {
    const input = event as InputEvent;
    const text = composition.take(input);
    const selection = root.ownerDocument.getSelection();
    const node = selection?.focusNode;
    if (
      !text ||
      !input.data ||
      !selection?.isCollapsed ||
      !(node instanceof Text) ||
      !root.contains(node)
    )
      return;
    const start = selection.focusOffset - input.data.length;
    if (start < 0 || node.substringData(start, input.data.length) !== input.data) return;
    node.replaceData(start, input.data.length, text);
    selection.collapse(node, start + text.length);
  };
  root.addEventListener("input", onInput);
  return () => {
    root.removeEventListener("input", onInput);
    composition.dispose();
  };
}
