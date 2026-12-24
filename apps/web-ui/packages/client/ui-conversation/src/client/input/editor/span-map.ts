import { Fragment, type Node } from "prosemirror-model";
import { TextSelection, type Transaction } from "prosemirror-state";
import type { EditSelection } from "../../contract/draft-editor.ts";
import { forEachLeafBlock } from "./projection.ts";
import { composerSchema as schema } from "./schema.ts";

/** Only a chip may introduce a placeholder in the detect projection. */
const REFERENCE_PLACEHOLDER_RE = /[\uE100-\uE11D\uFFFC]/gu;

export function cleanText(text: string): string {
  return text.replace(REFERENCE_PLACEHOLDER_RE, "").replace(/\r\n?/gu, "\n");
}

export function inlineText(text: string): Node[] {
  const nodes: Node[] = [];
  cleanText(text)
    .split("\n")
    .forEach((line, index) => {
      if (index) nodes.push(schema.node("hard_break"));
      if (line) nodes.push(schema.text(line));
    });
  return nodes;
}

function position(doc: Node, offset: number): number | null {
  if (!Number.isInteger(offset) || offset < 0) return null;
  let found: number | null = null;
  forEachLeafBlock(doc, ({ node, contentStart, detectStart, detectEnd }) => {
    if (offset < detectStart) return false;
    if (offset <= detectEnd) {
      if (node.isTextblock) found = contentStart + (offset - detectStart);
      return false;
    }
    return;
  });
  return found;
}

export function $replaceDetectSpanWithNodes(
  tr: Transaction,
  span: EditSelection,
  nodes: readonly Node[],
): Transaction | null {
  const from = position(tr.doc, span.start);
  const to = position(tr.doc, span.end);
  if (from === null || to === null || from > to) return null;
  const content = Fragment.fromArray(nodes);
  tr.replaceWith(from, to, content);
  return tr.setSelection(TextSelection.create(tr.doc, from + content.size));
}

export function $replaceDetectSpanWithText(
  tr: Transaction,
  span: EditSelection,
  text: string,
): Transaction | null {
  const from = position(tr.doc, span.start);
  const to = position(tr.doc, span.end);
  if (from === null || to === null || from > to) return null;
  const clean = cleanText(text);
  const inCodeBlock = tr.doc.resolve(from).parent.type.spec.code === true;
  const nodes = inCodeBlock ? (clean ? [schema.text(clean)] : []) : inlineText(clean);
  const content = Fragment.fromArray(nodes);
  tr.replaceWith(from, to, content);
  return tr.setSelection(TextSelection.create(tr.doc, from + content.size));
}
