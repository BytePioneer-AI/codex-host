import {
  skillReferences,
  SKILL_REFERENCE_SOURCE,
} from "@codexhost/shared-contracts/skill-reference";
import type { Transaction } from "prosemirror-state";
import type { Mark, Node } from "prosemirror-model";
import type { ReferenceInsert } from "../../contract/draft-editor.ts";

/** Apply to the originating edit so a single undo also removes derived chips. */
export function convertSkills(
  tr: Transaction,
  createChip: (ref: ReferenceInsert, marks?: readonly Mark[]) => Node,
): void {
  const start = tr.steps.length;
  tr.doc.descendants((node, pos) => {
    if (node.type.spec.code) return false;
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
  });
}
