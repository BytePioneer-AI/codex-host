import type { EditorView } from "prosemirror-view";
import type { ReferenceInsert } from "../../contract/draft-editor.ts";
import type { ChipAttrs } from "./projection.ts";

export function activateReference(
  view: EditorView,
  event: MouseEvent,
  open: (
    source: string | undefined,
    reference: Pick<ReferenceInsert, "ref" | "appearance">,
  ) => boolean,
): boolean {
  if (
    !(event.target instanceof Element) ||
    event.button !== 0 ||
    event.detail > 1 ||
    !view.state.selection.empty
  )
    return false;
  const chip = event.target.closest("[data-composer-chip]");
  if (chip) {
    const pos = view.posAtDOM(chip, 0, -1);
    const node = view.state.doc.nodeAt(pos);
    if (node?.type.name !== "reference_chip") return false;
    const attrs = node.attrs as ChipAttrs;
    return (
      !attrs.invalid &&
      open(attrs.source, {
        ref: attrs.ref,
        ...(attrs.appearance == null ? {} : { appearance: attrs.appearance }),
      })
    );
  }
  const token = event.target.closest("[data-composer-text-ref]");
  return token !== null && open(undefined, { ref: token.textContent ?? "" });
}
