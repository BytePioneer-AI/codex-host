/** Recognize OpenAI inline citation markers in Markdown's raw-source grammar. */
import type { Text } from "mdast";
import type { CompileContext, Extension as MdastExtension, Token } from "mdast-util-from-markdown";
import type { Construct, Extension, State } from "micromark-util-types";

declare module "micromark-util-types" {
  interface TokenTypeMap {
    codexWebCitation: "codexWebCitation";
  }
}

/**
 * Web-search citation marker, in the shape the renderer consumes: models
 * trained on OpenAI's citation format occasionally emit
 * `\uE200cite\uE202<ref_id>\uE201` (one `\uE202`-separated ref per source,
 * with an optional trailing line locator) into reply text. The harness does
 * not carry a ref-id → source-URL mapping, so the marker renders nothing —
 * the same way an unresolvable `:codex-annotation` does — instead of leaking
 * private-use characters and internal ids as raw text.
 */
export interface CodexWebCitationNode {
  type: "codexWebCitation";
  /** Cited source ids in marker order; a trailing `L…` locator is dropped. */
  refs: string[];
  position?: Text["position"];
}

declare module "mdast" {
  interface PhrasingContentMap {
    codexWebCitation: CodexWebCitationNode;
  }
  interface RootContentMap {
    codexWebCitation: CodexWebCitationNode;
  }
}

const START = 0xe200;
const DELIMITER = 0xe202;
const STOP = 0xe201;
const REF = /^[A-Za-z0-9_-]+$/;
const LOCATOR = /^L\d+(?:-L\d+)?$/;

type MarkerToken = Token & { refs: string[] };

/** Read one well-formed marker at `start`; `undefined` leaves the text alone. */
function readMarker(source: string, start: number): { end: number; refs: string[] } | undefined {
  if (source.charCodeAt(start) !== START || !source.startsWith("cite", start + 1)) return undefined;
  let at = start + 5;
  const refs: string[] = [];
  for (;;) {
    if (source.charCodeAt(at) !== DELIMITER) return undefined;
    at++;
    let partEnd = at;
    while (
      partEnd < source.length &&
      source.charCodeAt(partEnd) !== DELIMITER &&
      source.charCodeAt(partEnd) !== STOP
    ) {
      partEnd++;
    }
    const part = source.slice(at, partEnd);
    if (!REF.test(part)) return undefined;
    if (source.charCodeAt(partEnd) === STOP) {
      // A trailing line locator narrows the cited span; the display keeps only
      // the sources themselves.
      if (!LOCATOR.test(part)) refs.push(part);
      return { end: partEnd + 1, refs };
    }
    if (partEnd >= source.length) return undefined;
    refs.push(part);
    at = partEnd;
  }
}

function enterMarker(this: CompileContext, token: Token): void {
  this.enter(
    { type: "codexWebCitation", refs: (token as MarkerToken).refs } as CodexWebCitationNode,
    token,
  );
}

function exitMarker(this: CompileContext, token: Token): void {
  this.exit(token);
}

/**
 * Register only at the marker's start character: code spans and code blocks
 * keep their literal content, so markers quoted in prose stay visible.
 */
export function citationMarkerSyntax(source: string): Extension {
  const construct: Construct = {
    name: "codexWebCitation",
    tokenize(effects, ok, nok) {
      const context = this;
      const marker = readMarker(source, context.now().offset);
      if (marker === undefined) return nok;
      const end = marker.end;
      const refs = marker.refs;
      return start;

      function start(code: number | null): State | undefined {
        (effects.enter("codexWebCitation") as MarkerToken).refs = refs;
        return consume(code);
      }

      function consume(code: number | null): State | undefined {
        if (context.now().offset === end) {
          effects.exit("codexWebCitation");
          return ok(code);
        }
        effects.consume(code);
        return consume;
      }
    },
  };
  return { text: { [START]: construct } };
}

/** Convert each recognized marker to the node consumed by the renderer. */
export function citationMarkerMdast(): MdastExtension {
  return {
    enter: { codexWebCitation: enterMarker },
    exit: { codexWebCitation: exitMarker },
  };
}
