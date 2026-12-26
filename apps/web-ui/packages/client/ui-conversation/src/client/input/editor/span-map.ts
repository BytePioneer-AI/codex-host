import { Fragment, type Node } from "prosemirror-model";
import { TextSelection, type Transaction } from "prosemirror-state";
import type { EditSelection } from "../../contract/draft-editor.ts";
import { forEachLeafBlock, textblockDetectToContent, type LeafBlockVisit } from "./projection.ts";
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
  const leaves: LeafBlockVisit[] = [];
  forEachLeafBlock(doc, (entry) => {
    leaves.push(entry);
  });
  let found: number | null = null;
  for (let i = 0; i < leaves.length; i += 1) {
    const entry = leaves[i]!;
    const {
      node,
      pos,
      contentStart,
      contentEnd,
      detectStart,
      detectEnd,
      contentDetectStart,
      contentDetectEnd,
    } = entry;
    if (offset < detectStart) {
      found = null;
      break;
    }
    if (offset <= detectEnd) {
      if (node.isTextblock) {
        if (node.type.spec.code === true) {
          if (offset < contentDetectStart) found = contentStart;
          else if (offset <= contentDetectEnd) found = contentStart + (offset - contentDetectStart);
          else found = contentEnd;
        } else {
          found = textblockDetectToContent(node, contentStart, detectStart, offset);
        }
      } else {
        found = i === leaves.length - 1 ? pos + node.nodeSize : pos;
      }
      break;
    }
  }
  return found;
}

function codeBlockNodeText(node: Node): string {
  if (node.type.name === "reference_chip") return String(node.attrs.clipboardText ?? "");
  if (node.type.name === "hard_break") return "\n";
  return node.text ?? "";
}

function placeCaretAfterReplace(tr: Transaction, to: number): Transaction {
  const end = tr.mapping.map(to, 0);
  return tr.setSelection(TextSelection.near(tr.doc.resolve(end), -1));
}

export function $replaceDetectSpanWithNodes(
  tr: Transaction,
  span: EditSelection,
  nodes: readonly Node[],
): Transaction | null {
  const from = position(tr.doc, span.start);
  const to = position(tr.doc, span.end);
  if (from === null || to === null || from > to) return null;
  const inCode = tr.doc.resolve(from).parent.type.spec.code === true;
  const plain = inCode ? nodes.map(codeBlockNodeText).join("") : "";
  const content = Fragment.fromArray(inCode ? (plain ? [schema.text(plain)] : []) : nodes);
  tr.replaceWith(from, to, content);
  return placeCaretAfterReplace(tr, to);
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
  return placeCaretAfterReplace(tr, to);
}
