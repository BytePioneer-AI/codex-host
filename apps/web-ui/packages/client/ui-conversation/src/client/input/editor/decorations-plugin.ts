import clsx from "clsx";
import { Plugin, PluginKey } from "prosemirror-state";
import { Decoration, DecorationSet } from "prosemirror-view";
import type { Node } from "prosemirror-model";
import { scanTextRefs } from "../decorations.ts";
import { changedDocRanges } from "./skill-reference.ts";
import css from "./composer-editor.module.css";

export type Lexicon = ReadonlyMap<"/" | "@" | "#", readonly string[]>;
export const decorations = new PluginKey<DecorationSet>("composer-decorations");

export function decorationsPlugin(
  lexicon: () => Lexicon,
  claim: () => string | null,
  composing: () => boolean,
) {
  function pushNodeDecorations(
    node: Node,
    pos: number,
    token: string | null,
    firstIsParagraph: boolean,
    lex: Lexicon,
    out: Decoration[],
  ): void {
    const text = node.text;
    if (!text || !/[/@]/u.test(text)) return;
    if (node.marks.some((mark) => mark.type.spec.code)) return;
    const claimed =
      firstIsParagraph &&
      pos === 1 &&
      token &&
      (text.startsWith(token) || text === token.trimEnd());
    if (claimed) {
      out.push(
        Decoration.inline(pos, pos + Math.min(token.length, text.length), {
          "data-composer-claim": "",
        }),
      );
    }
    for (const range of scanTextRefs(text, lex)) {
      if (claimed && range.start === 0) continue;
      out.push(
        Decoration.inline(pos + range.start, pos + range.end, {
          class: clsx(css.reference, css.textRef, range.trigger === "/" && css.openable),
          spellcheck: "false",
          "data-composer-text-ref": "",
        }),
      );
    }
  }
  function scan(doc: Node) {
    const ranges: Decoration[] = [];
    const token = claim();
    const lex = lexicon();
    const firstIsParagraph = doc.firstChild?.type.name === "paragraph";
    doc.descendants((node, pos) => {
      if (node.type.spec.code) return false;
      pushNodeDecorations(node, pos, token, firstIsParagraph, lex, ranges);
    });
    return ranges.length === 0 ? DecorationSet.empty : DecorationSet.create(doc, ranges);
  }
  return new Plugin<DecorationSet>({
    key: decorations,
    state: {
      init: (_, state) => scan(state.doc),
      apply(tr, set) {
        const meta = tr.getMeta(decorations);
        if (!tr.docChanged && !meta) return set;
        if (meta !== "force" && composing()) return set.map(tr.mapping, tr.doc);
        if (meta || !tr.docChanged) return scan(tr.doc);
        const token = claim();
        if (token !== null) return scan(tr.doc);
        const dirty = changedDocRanges(tr);
        if (dirty === null) return scan(tr.doc);
        const mapped = set.map(tr.mapping, tr.doc);
        const lex = lexicon();
        const docSize = tr.doc.content.size;
        const stale: Decoration[] = [];
        const added: Decoration[] = [];
        let maxVisitedEnd = 0;
        let straddled = false;
        const visit = (node: Node, pos: number): boolean | void => {
          if (straddled) return false;
          if (node.type.spec.code) return false;
          if (!node.isText) return;
          const end = pos + node.nodeSize;
          if (end <= maxVisitedEnd) return;
          maxVisitedEnd = end;
          for (const found of mapped.find(pos, end)) {
            if (found.from < pos || found.to > end) {
              straddled = true;
              return false;
            }
            stale.push(found);
          }
          pushNodeDecorations(node, pos, null, false, lex, added);
        };
        for (const range of dirty) {
          tr.doc.nodesBetween(Math.max(0, range.from - 1), Math.min(docSize, range.to + 1), visit);
          if (straddled) return scan(tr.doc);
        }
        if (stale.length === 0 && added.length === 0) return mapped;
        const pruned = stale.length === 0 ? mapped : mapped.remove(stale);
        return added.length === 0 ? pruned : pruned.add(tr.doc, added);
      },
    },
    props: { decorations: (state) => decorations.getState(state) },
  });
}
