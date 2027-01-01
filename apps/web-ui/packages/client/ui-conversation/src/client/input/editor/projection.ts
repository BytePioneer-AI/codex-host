import type { Node as PMNode } from "prosemirror-model";
import type { EditorState } from "prosemirror-state";
import type {
  DraftEditorHandle,
  EditSelection,
  Occurrence,
  ReferenceInsert,
} from "../../contract/draft-editor.ts";
import { codeFenceFor, inlineCodeSpan, serializeDocToMarkdown } from "./markdown-codec.ts";

export interface EditorProjection {
  readonly detectText: string;
  readonly clipboardText: string;
  readonly occurrences: readonly Occurrence[];
  readonly selection: EditSelection | null;
  readonly caret: number | null;
  readonly rich: boolean;
}

export type ChipAttrs = ReferenceInsert & { occurrenceId: number; invalid: boolean };

export interface LeafBlockVisit {
  readonly node: PMNode;
  readonly pos: number;
  readonly contentStart: number;
  readonly contentEnd: number;
  /** Rendered detect range of the whole block, including code fences. */
  readonly detectStart: number;
  readonly detectEnd: number;
  /** Detect range mapped to the block's editable content (inside code fences). */
  readonly contentDetectStart: number;
  readonly contentDetectEnd: number;
  readonly index: number;
}

function isCodeMarked(child: PMNode): boolean {
  return child.marks.some((mark) => mark.type.spec.code === true);
}

function inlineDetectText(node: PMNode): string {
  let text = "";
  node.forEach((child) => {
    if (child.type.name === "reference_chip") text += "\uFFFC";
    else if (child.type.name === "hard_break") text += "\n";
    else if (isCodeMarked(child)) text += inlineCodeSpan(child.text ?? "");
    else text += child.text ?? "";
  });
  return text;
}

function childDetectLength(child: PMNode): number {
  if (child.type.name === "reference_chip" || child.type.name === "hard_break") return 1;
  const value = child.text ?? "";
  return isCodeMarked(child) ? inlineCodeSpan(value).length : value.length;
}

function codeBlockOpening(node: PMNode): string {
  return codeFenceFor(node.textContent, 3) + String(node.attrs.language ?? "") + "\n";
}

function codeBlockClosing(node: PMNode): string {
  return codeFenceFor(node.textContent, 3);
}

/** Map a ProseMirror position inside a textblock to its detect-text offset. */
export function textblockContentToDetect(
  node: PMNode,
  contentStart: number,
  detectStart: number,
  targetPos: number,
): number {
  const contentOffset = targetPos - contentStart;
  let content = 0;
  let detect = detectStart;
  let result: number | null = null;
  node.forEach((child) => {
    if (result !== null) return;
    const size = child.nodeSize;
    const length = childDetectLength(child);
    if (contentOffset <= content) {
      result = detect;
      return;
    }
    if (contentOffset < content + size) {
      result = isCodeMarked(child)
        ? detect + (length - size) / 2 + (contentOffset - content)
        : detect + (contentOffset - content);
      return;
    }
    if (contentOffset === content + size) {
      result = detect + length;
      return;
    }
    content += size;
    detect += length;
  });
  return result ?? detect;
}

/** Map a detect-text offset inside a textblock back to its ProseMirror position. */
export function textblockDetectToContent(
  node: PMNode,
  contentStart: number,
  detectStart: number,
  offset: number,
): number {
  let content = 0;
  let detect = detectStart;
  let result: number | null = null;
  node.forEach((child) => {
    if (result !== null) return;
    const size = child.nodeSize;
    const length = childDetectLength(child);
    if (offset <= detect) {
      result = contentStart + content;
      return;
    }
    if (offset <= detect + length) {
      if (isCodeMarked(child)) {
        const open = (length - size) / 2;
        if (offset <= detect + open) result = contentStart + content;
        else if (offset <= detect + open + size)
          result = contentStart + content + (offset - detect - open);
        else result = contentStart + content + size;
      } else {
        result = contentStart + content + (offset - detect);
      }
      return;
    }
    content += size;
    detect += length;
  });
  return result ?? contentStart + content;
}

/**
 * Walk every leaf block (textblock or atom block such as horizontal_rule) in
 * document order, pairing ProseMirror positions with detect-text UTF-16 ranges.
 * Code blocks contribute their Markdown fences and inline code contributes its
 * backtick delimiters so trigger detection sees the same code context.
 */
export function forEachLeafBlock(
  doc: PMNode,
  visit: (entry: LeafBlockVisit) => boolean | void,
): void {
  let index = 0;
  let detectOffset = 0;
  let stopped = false;

  doc.descendants((node, pos) => {
    if (stopped) return false;
    if (node.isTextblock) {
      if (index > 0) detectOffset += 1;
      const detectStart = detectOffset;
      const size = node.content.size;
      let contentDetectStart = detectStart;
      let contentDetectEnd: number;
      let detectEnd: number;
      if (node.type.spec.code === true) {
        const opening = codeBlockOpening(node);
        const closing = codeBlockClosing(node);
        contentDetectStart = detectStart + opening.length;
        contentDetectEnd = contentDetectStart + size;
        detectEnd = contentDetectEnd + (size ? 1 : 0) + closing.length;
      } else {
        contentDetectEnd = detectStart + inlineDetectText(node).length;
        detectEnd = contentDetectEnd;
      }
      detectOffset = detectEnd;
      const keepGoing = visit({
        node,
        pos,
        contentStart: pos + 1,
        contentEnd: pos + 1 + size,
        detectStart,
        detectEnd,
        contentDetectStart,
        contentDetectEnd,
        index,
      });
      index += 1;
      if (keepGoing === false) stopped = true;
      return false;
    }
    if (node.isBlock && node.isLeaf) {
      if (index > 0) detectOffset += 1;
      const detectStart = detectOffset;
      const keepGoing = visit({
        node,
        pos,
        contentStart: pos,
        contentEnd: pos,
        detectStart,
        detectEnd: detectStart,
        contentDetectStart: detectStart,
        contentDetectEnd: detectStart,
        index,
      });
      index += 1;
      if (keepGoing === false) stopped = true;
      return false;
    }
    return true;
  });
}

export function projectComposer({ doc, selection }: EditorState): EditorProjection {
  const fromPos = selection.$from.pos;
  const toPos = selection.$to.pos;
  const emptySel = selection.empty;
  let detectText = "";
  let rich = false;
  let plainClipboard = "";
  const plainOccurrences: Occurrence[] = [];
  let blockIndex = 0;
  let expectedTopLevelPos = 0;
  let start: number | null = null;
  let end: number | null = null;
  let lastDetectEnd = 0;

  doc.descendants((node, pos) => {
    if (node.isTextblock) {
      if (blockIndex > 0) {
        detectText += "\n";
        if (!rich) plainClipboard += "\n";
      }
      if (!rich && (node.type.name !== "paragraph" || pos !== expectedTopLevelPos)) {
        rich = true;
        plainOccurrences.length = 0;
        plainClipboard = "";
      }
      if (!rich) expectedTopLevelPos += node.nodeSize;

      const detectStart = detectText.length;
      const contentStart = pos + 1;
      const contentEnd = contentStart + node.content.size;
      const needStart = start === null && fromPos <= contentEnd;
      const needEnd = !emptySel && end === null && toPos <= contentEnd;

      if (needStart && fromPos < contentStart) {
        start = fromPos <= pos ? lastDetectEnd : detectStart;
      }
      if (needEnd && toPos < contentStart) {
        end = toPos <= pos ? lastDetectEnd : detectStart;
      }

      const codeBlock = node.type.spec.code === true;
      const opening = codeBlock ? codeBlockOpening(node) : "";
      if (codeBlock) detectText += opening;
      const contentDetectStart = detectStart + opening.length;

      if (codeBlock) {
        if (needStart && start === null) {
          start = contentDetectStart + (fromPos - contentStart);
        }
        if (needEnd && end === null) {
          end = contentDetectStart + (toPos - contentStart);
        }
        node.forEach((child) => {
          detectText += child.text ?? "\n";
        });
        if (node.content.size) detectText += "\n";
        detectText += codeBlockClosing(node);
      } else {
        let contentOffset = 0;
        node.forEach((child) => {
          const childDetectStart = detectText.length;
          const size = child.nodeSize;
          if (!rich && child.marks.length > 0) {
            rich = true;
            plainOccurrences.length = 0;
            plainClipboard = "";
          }
          let length: number;
          let codeMarked = false;
          if (child.type.name === "reference_chip") {
            const chip = child.attrs as ChipAttrs;
            if (!rich) {
              plainOccurrences.push({
                source: chip.source,
                ref: chip.ref,
                label: chip.label,
                occurrenceId: chip.occurrenceId,
                offset: plainClipboard.length,
                length: chip.clipboardText.length,
                clipboardText: chip.clipboardText,
                ...(chip.appearance == null ? {} : { appearance: chip.appearance }),
                ...(chip.invalid ? { invalid: true } : {}),
              });
              plainClipboard += chip.clipboardText;
            }
            detectText += "\uFFFC";
            length = 1;
          } else {
            const text = child.text ?? "\n";
            if (child.type.name === "hard_break") {
              detectText += "\n";
              length = 1;
            } else if (isCodeMarked(child)) {
              const span = inlineCodeSpan(text);
              detectText += span;
              length = span.length;
              codeMarked = true;
            } else {
              detectText += text;
              length = text.length;
            }
            if (!rich) plainClipboard += text;
          }

          if (needStart && start === null) {
            const target = fromPos - contentStart;
            if (target <= contentOffset) start = childDetectStart;
            else if (target < contentOffset + size) {
              start = codeMarked
                ? childDetectStart + (length - size) / 2 + (target - contentOffset)
                : childDetectStart + (target - contentOffset);
            } else if (target === contentOffset + size) {
              start = childDetectStart + length;
            }
          }
          if (needEnd && end === null) {
            const target = toPos - contentStart;
            if (target <= contentOffset) end = childDetectStart;
            else if (target < contentOffset + size) {
              end = codeMarked
                ? childDetectStart + (length - size) / 2 + (target - contentOffset)
                : childDetectStart + (target - contentOffset);
            } else if (target === contentOffset + size) {
              end = childDetectStart + length;
            }
          }
          contentOffset += size;
        });
        if (needStart && start === null) start = detectText.length;
        if (needEnd && end === null) end = detectText.length;
      }

      lastDetectEnd = detectText.length;
      blockIndex += 1;
      return false;
    }
    if (node.isBlock && node.isLeaf) {
      if (blockIndex > 0) {
        detectText += "\n";
        if (!rich) plainClipboard += "\n";
      }
      if (!rich) {
        rich = true;
        plainOccurrences.length = 0;
        plainClipboard = "";
      }
      const detectStart = detectText.length;
      if (start === null && fromPos <= pos + node.nodeSize) start = detectStart;
      if (!emptySel && end === null && toPos <= pos + node.nodeSize) end = detectStart;
      lastDetectEnd = detectStart;
      blockIndex += 1;
      return false;
    }
    if (!rich && node.isBlock && node.type.name !== "paragraph") {
      rich = true;
      plainOccurrences.length = 0;
      plainClipboard = "";
    }
    return true;
  });

  const serialized = rich ? serializeDocToMarkdown(doc) : null;
  const clipboardText = serialized ? serialized.text : plainClipboard;
  const occurrences = serialized ? serialized.occurrences : plainOccurrences;
  const finalStart = start ?? detectText.length;
  const finalEnd = emptySel ? finalStart : (end ?? detectText.length);

  return {
    detectText,
    clipboardText,
    occurrences,
    selection: { start: finalStart, end: finalEnd },
    caret: emptySel ? finalStart : null,
    rich,
  };
}

/** Snap a cut inside the clipboard expansion of a chip to its trailing edge. */
export function detectOffsetOfClipboardOffset(
  projection: EditorProjection,
  offset: number,
): number {
  let extra = 0;
  for (const chip of projection.occurrences) {
    if (offset <= chip.offset) break;
    if (offset < chip.offset + chip.length) return chip.offset - extra + 1;
    extra += chip.length - 1;
  }
  return Math.min(offset - extra, projection.detectText.length);
}

export function readEditorDetectText(editor: DraftEditorHandle): string {
  return editor.detectText;
}
