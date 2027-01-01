import {
  skillReferences,
  SKILL_REFERENCE_SOURCE,
} from "@codexhost/shared-contracts/skill-reference";
import type { Transaction } from "prosemirror-state";
import type { Mark, Node } from "prosemirror-model";
import type { ReferenceInsert } from "../../contract/draft-editor.ts";

/** Merged document ranges modified by `tr`, or null when a full scan is required. */
export function changedDocRanges(tr: Transaction): Array<{ from: number; to: number }> | null {
  if (tr.steps.length === 0) return null;
  const docSize = tr.doc.content.size;
  const ranges: Array<{ from: number; to: number }> = [];
  for (let i = 0; i < tr.mapping.maps.length; i++) {
    const map = tr.mapping.maps[i]!;
    const rest = tr.mapping.slice(i + 1);
    let sawRange = false;
    map.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
      sawRange = true;
      const from = Math.max(0, rest.map(newStart, -1));
      const to = Math.min(docSize, rest.map(newEnd, 1));
      ranges.push(
        from === to ? { from: Math.max(0, from - 1), to: Math.min(docSize, to + 1) } : { from, to },
      );
    });
    if (!sawRange) return null;
  }
  if (ranges.length <= 1) return ranges;
  ranges.sort((a, b) => a.from - b.from || a.to - b.to);
  const merged = [ranges[0]!];
  for (let i = 1; i < ranges.length; i++) {
    const prev = merged[merged.length - 1]!;
    const cur = ranges[i]!;
    if (cur.from <= prev.to) prev.to = Math.max(prev.to, cur.to);
    else merged.push(cur);
  }
  return merged;
}

/** Apply to the originating edit so a single undo also removes derived chips. */
export function convertSkills(
  tr: Transaction,
  createChip: (ref: ReferenceInsert, marks?: readonly Mark[]) => Node,
): void {
  const start = tr.steps.length;
  const doc = tr.doc;
  let maxVisitedEnd = 0;
  const visit = (node: Node, pos: number): boolean | void => {
    if (node.type.spec.code) return false;
    if (!node.isText) return;
    const end = pos + node.nodeSize;
    if (end <= maxVisitedEnd) return;
    maxVisitedEnd = end;
    if (!node.text?.includes("[$")) return;
    if (node.marks.some((mark) => mark.type.spec.code)) return;
    for (const match of skillReferences(node.text)) {
      const from = tr.mapping.slice(start).map(pos + match.start);
      tr.replaceWith(
        from,
        from + match.text.length,
        createChip(
          {
            source: SKILL_REFERENCE_SOURCE,
            ref: match.text,
            label: match.name,
            appearance: "skill",
            clipboardText: match.text,
          },
          node.marks,
        ),
      );
    }
  };
  const ranges = changedDocRanges(tr);
  if (ranges === null) {
    doc.descendants(visit);
    return;
  }
  for (const range of ranges) {
    doc.nodesBetween(range.from, range.to, visit);
  }
}
