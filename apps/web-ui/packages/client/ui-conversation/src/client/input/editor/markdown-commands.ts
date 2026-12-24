import { lift } from "prosemirror-commands";
import { Fragment, type Node as PMNode } from "prosemirror-model";
import { TextSelection, type Command, type EditorState, type Transaction } from "prosemirror-state";

/** Lift a `list_item` at `itemDepth` out of its enclosing bullet or ordered list. */
function liftListItemOut(
  state: EditorState,
  dispatch: ((tr: Transaction) => void) | undefined,
  itemDepth: number,
): boolean {
  const { $from } = state.selection;
  const listDepth = itemDepth - 1;
  if (listDepth < 1) return false;
  const list = $from.node(listDepth);
  if (list.type.name !== "bullet_list" && list.type.name !== "ordered_list") return false;

  const itemIndex = $from.index(listDepth);
  const item = list.child(itemIndex);
  let itemOffset = 0;
  for (let i = 0; i < itemIndex; i++) itemOffset += list.child(i).nodeSize;

  const replacements: PMNode[] = [];
  let beforeSize = 0;
  if (itemIndex > 0) {
    const beforeList = list.copy(list.content.cut(0, itemOffset));
    replacements.push(beforeList);
    beforeSize = beforeList.nodeSize;
  }
  item.forEach((child) => {
    replacements.push(child);
  });
  if (itemIndex < list.childCount - 1) {
    const afterContent = list.content.cut(itemOffset + item.nodeSize);
    const afterAttrs =
      list.type.name === "ordered_list"
        ? { order: itemIndex === 0 ? list.attrs.order : 1 }
        : list.attrs;
    replacements.push(list.type.create(afterAttrs, afterContent));
  }

  if (dispatch) {
    const listStart = $from.before(listDepth);
    const listEnd = $from.after(listDepth);
    const tr = state.tr.replaceWith(listStart, listEnd, Fragment.fromArray(replacements));
    const caretPos = listStart + beforeSize + 1;
    tr.setSelection(TextSelection.create(tr.doc, Math.min(caretPos, tr.doc.content.size)));
    dispatch(tr.scrollIntoView());
  }
  return true;
}

/** Insert a newline matching the active block: literal `\n` inside code blocks, `hard_break` elsewhere. */
export const insertLineBreak: Command = (state, dispatch) => {
  const { $from } = state.selection;
  if ($from.parent.type.spec.code) {
    dispatch?.(state.tr.insertText("\n").scrollIntoView());
    return true;
  }
  const hardBreak = state.schema.nodes.hard_break;
  if (!hardBreak) return false;
  dispatch?.(state.tr.replaceSelectionWith(hardBreak.create()).scrollIntoView());
  return true;
};

/** Unwrap heading, empty code block, list item, or blockquote on Backspace at block start. */
export const unwrapMarkdownBlockOnBackspace: Command = (state, dispatch) => {
  const { selection } = state;
  if (!selection.empty) return false;
  const { $from } = selection;
  if ($from.parentOffset !== 0) return false;

  const paragraph = state.schema.nodes.paragraph;
  if (!paragraph) return false;
  const parent = $from.parent;

  if (
    parent.type.name === "heading" ||
    (parent.type.name === "code_block" && parent.content.size === 0)
  ) {
    dispatch?.(state.tr.setBlockType($from.before(), $from.after(), paragraph).scrollIntoView());
    return true;
  }

  if ($from.depth >= 2 && $from.index($from.depth - 1) === 0) {
    const container = $from.node($from.depth - 1);
    if (container.type.name === "list_item") {
      return liftListItemOut(state, dispatch, $from.depth - 1);
    }
    if (container.type.name === "blockquote") {
      return lift(state, dispatch);
    }
  }

  return false;
};

/** Convert the document's leading block into a top-level paragraph, preserving remaining blocks. */
export function normalizeLeadingBlockToParagraph(tr: Transaction): void {
  const paragraph = tr.doc.type.schema.nodes.paragraph;
  if (!paragraph) return;
  let guard = 0;
  while (guard++ < 32) {
    const first = tr.doc.firstChild;
    if (!first || first.type.name === "paragraph") return;
    if (first.type.name === "heading" || first.type.name === "code_block") {
      tr.setNodeMarkup(0, paragraph);
      return;
    }
    if (first.type.name === "blockquote") {
      const inner = first.child(0);
      const replacements =
        first.childCount > 1 ? [inner, first.copy(first.content.cut(inner.nodeSize))] : [inner];
      tr.replaceWith(0, first.nodeSize, Fragment.fromArray(replacements));
      continue;
    }
    if (first.type.name === "bullet_list" || first.type.name === "ordered_list") {
      const item = first.child(0);
      const replacements: PMNode[] = [];
      item.forEach((child) => {
        replacements.push(child);
      });
      if (first.childCount > 1) {
        replacements.push(first.type.create(first.attrs, first.content.cut(item.nodeSize)));
      }
      tr.replaceWith(0, first.nodeSize, Fragment.fromArray(replacements));
      continue;
    }
    return;
  }
}

/** Split a list item on plain Enter (e.g. touch keyboards), or exit the list on an empty item. */
export const splitMarkdownListItem: Command = (state, dispatch) => {
  const { $from, $to } = state.selection;
  if (!$from.sameParent($to) || $from.depth < 2) return false;
  const itemDepth = $from.depth - 1;
  const item = $from.node(itemDepth);
  if (item.type.name !== "list_item" || $from.parent.type.name !== "paragraph") return false;

  if (item.childCount === 1 && $from.parent.content.size === 0) {
    return liftListItemOut(state, dispatch, itemDepth);
  }
  if ($from.index(itemDepth) !== 0) return false;

  if (dispatch) {
    const tr = state.tr.deleteSelection();
    tr.split(tr.selection.from, 2);
    dispatch(tr.scrollIntoView());
  }
  return true;
};
