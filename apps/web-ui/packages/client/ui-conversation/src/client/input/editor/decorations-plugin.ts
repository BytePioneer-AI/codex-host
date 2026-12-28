import clsx from "clsx";
import { Plugin, PluginKey } from "prosemirror-state";
import { Decoration, DecorationSet } from "prosemirror-view";
import type { Node } from "prosemirror-model";
import { scanTextRefs } from "../decorations.ts";
import css from "./composer-editor.module.css";

export type Lexicon = ReadonlyMap<"/" | "@" | "#", readonly string[]>;
export const decorations = new PluginKey<DecorationSet>("composer-decorations");

export function decorationsPlugin(
  lexicon: () => Lexicon,
  claim: () => string | null,
  composing: () => boolean,
) {
  function scan(doc: Node) {
    const ranges: Decoration[] = [];
    const token = claim();
    const firstIsParagraph = doc.firstChild?.type.name === "paragraph";
    doc.descendants((node, pos) => {
      if (node.type.spec.code) return false;
      const text = node.text;
      if (!text || !/[/@]/u.test(text)) return;
      if (node.marks.some((mark) => mark.type.spec.code)) return;
      const claimed =
        firstIsParagraph &&
        pos === 1 &&
        token &&
        (text.startsWith(token) || text === token.trimEnd());
      if (claimed) {
        ranges.push(
          Decoration.inline(pos, pos + Math.min(token.length, text.length), {
            "data-composer-claim": "",
          }),
        );
      }
      for (const range of scanTextRefs(text, lexicon())) {
        if (claimed && range.start === 0) continue;
        ranges.push(
          Decoration.inline(pos + range.start, pos + range.end, {
            class: clsx(css.reference, css.textRef, range.trigger === "/" && css.openable),
            spellcheck: "false",
            "data-composer-text-ref": "",
          }),
        );
      }
    });
    return DecorationSet.create(doc, ranges);
  }
  return new Plugin<DecorationSet>({
    key: decorations,
    state: {
      init: (_, state) => scan(state.doc),
      apply(tr, set) {
        if (!tr.docChanged && !tr.getMeta(decorations)) return set;
        return composing() ? set.map(tr.mapping, tr.doc) : scan(tr.doc);
      },
    },
    props: { decorations: (state) => decorations.getState(state) },
  });
}
