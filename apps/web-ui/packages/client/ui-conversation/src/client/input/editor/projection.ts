import type { Node as PMNode } from "prosemirror-model";
import type { EditorState } from "prosemirror-state";
import type {
  DraftEditorHandle,
  EditSelection,
  Occurrence,
  ReferenceInsert,
} from "../../contract/draft-editor.ts";
import { serializeDocToMarkdown } from "./markdown-codec.ts";
import { hasRichMarkdown } from "./schema.ts";

export interface EditorProjection {
  readonly detectText: string;
  readonly clipboardText: string;
  readonly occurrences: readonly Occurrence[];
  readonly selection: EditSelection | null;
  readonly caret: number | null;
}

export type ChipAttrs = ReferenceInsert & { occurrenceId: number; invalid: boolean };

export interface LeafBlockVisit {
  readonly node: PMNode;
  readonly pos: number;
  readonly contentStart: number;
  readonly contentEnd: number;
  readonly detectStart: number;
  readonly detectEnd: number;
  readonly index: number;
}

/**
 * Walk every leaf block (textblock or atom block such as horizontal_rule) in
 * document order, pairing ProseMirror positions with detect-text UTF-16 ranges.
 * Inside a textblock every inline child's PM nodeSize equals its detect length.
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
      const detectEnd = detectStart + size;
      detectOffset = detectEnd;
      const keepGoing = visit({
        node,
        pos,
        contentStart: pos + 1,
        contentEnd: pos + 1 + size,
        detectStart,
        detectEnd,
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
        index,
      });
      index += 1;
      if (keepGoing === false) stopped = true;
      return false;
    }
    return true;
  });
}

function detectOffsetAtPos(doc: PMNode, targetPos: number, detectLength: number): number {
  let result: number | null = null;
  let lastDetectEnd = 0;

  forEachLeafBlock(doc, ({ node, pos, contentStart, contentEnd, detectStart, detectEnd }) => {
    if (node.isTextblock) {
      if (targetPos < contentStart) {
        result = targetPos <= pos ? lastDetectEnd : detectStart;
        return false;
      }
      if (targetPos <= contentEnd) {
        result = detectStart + (targetPos - contentStart);
        return false;
      }
      lastDetectEnd = detectEnd;
      return;
    }
    if (targetPos <= pos + node.nodeSize) {
      result = detectStart;
      return false;
    }
    lastDetectEnd = detectEnd;
  });

  return result ?? detectLength;
}

export function projectComposer({ doc, selection }: EditorState): EditorProjection {
  let detectText = "";
  const rich = hasRichMarkdown(doc);
  let plainClipboard = "";
  const plainOccurrences: Occurrence[] = [];

  forEachLeafBlock(doc, ({ node, index }) => {
    if (index > 0) {
      detectText += "\n";
      if (!rich) plainClipboard += "\n";
    }
    if (!node.isTextblock) return;
    node.forEach((child) => {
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
      } else {
        const text = child.text ?? "\n";
        detectText += text;
        if (!rich) plainClipboard += text;
      }
    });
  });

  const serialized = rich ? serializeDocToMarkdown(doc) : null;
  const clipboardText = serialized ? serialized.text : plainClipboard;
  const occurrences = serialized ? serialized.occurrences : plainOccurrences;

  const { $from, $to } = selection;
  const start = detectOffsetAtPos(doc, $from.pos, detectText.length);
  const end =
    $to.depth === 0 ? detectText.length : detectOffsetAtPos(doc, $to.pos, detectText.length);

  return {
    detectText,
    clipboardText,
    occurrences,
    selection: { start, end },
    caret: selection.empty ? start : null,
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
