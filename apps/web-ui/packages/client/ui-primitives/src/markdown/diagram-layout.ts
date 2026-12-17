/**
 * Pure layout helpers for column-aligned plain-text diagrams inside Markdown
 * code blocks (box-drawing wireframes, architecture/tree diagrams, and ASCII
 * tables). Highlighted programming-language blocks are excluded so ordinary
 * code keeps its default wrapping behavior.
 */

import { supportsHighlighting } from "./highlight.ts";

/** Unicode Box Drawing block (`U+2500..U+257F`). */
const BOX_DRAWING_CHAR = /[\u2500-\u257F]/u;
/** Continuous box-drawing structural run (for example `┌──`, `───`, `└─┴`). */
const BOX_DRAWING_RUN = /[\u2500-\u257F]{3,}/u;
/** Horizontal border row of an ASCII box or table (`+---+---+`, `+===+===+`). */
const ASCII_BORDER_LINE = /^[ \t]*[+|](?:[-=]{2,}[+|])+[ \t]*$/u;
/** Pipe-delimited row of an ASCII box or table (`| col | col |`). */
const ASCII_PIPE_ROW = /^[ \t]*\|.*\|[ \t]*$/u;
/** Standard ASCII tree branch marker (`|--`, `+--`, `` `-- ``). */
const ASCII_TREE_BRANCH = /(?:^|\s)(?:\|--|\+--|`--)/u;

/**
 * East Asian Wide and Fullwidth characters (2 monospace columns in terminals
 * and diagram layouts; excludes halfwidth katakana `U+FF61..U+FF9F`).
 */
const WIDE_EAST_ASIAN_CHAR =
  /[\u3000-\u303F\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFE30-\uFE6F\uFF01-\uFF60\uFFE0-\uFFE6]/u;
// A fallback symbol font can advance by a whole em even in monospace text.
const DIAGRAM_SYMBOL = /[·\u2190-\u22ff\u2460-\u26ff\u2b00-\u2bff]/u;
const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const SYMBOL_ROW = /^[ \t·∿\u2190-\u21ff\u2580-\u25ff\u2b00-\u2bff\p{Emoji_Presentation}]+$/u;

/** Character cap for per-run width alignment spans to keep huge blocks fast. */
export const MAX_DIAGRAM_ALIGN_CHARS = 16_000;

/** Text with a shared advance, or a symbol with a fixed column count. */
export interface DiagramTextRun {
  readonly text: string;
  readonly wide: boolean;
  /** Explicit cells for glyphs with font-dependent advances. */
  readonly columns?: number;
}

/**
 * Whether a code block represents a column-aligned text diagram (UI wireframe,
 * architecture/tree diagram, or ASCII table) that breaks if soft-wrapped.
 *
 * Returns `false` for supported programming languages so regular code retains
 * its default wrap behavior.
 */
export function isSpatialDiagramCode(code: string, lang: string | undefined): boolean {
  if (code === "" || supportsHighlighting(lang)) return false;

  const lines = code.split(/\r?\n/u);
  let boxDrawingLines = 0;
  let hasAsciiBorder = false;
  let hasAsciiPipeRow = false;
  let asciiTreeLines = 0;
  let symbolRows = 0;

  for (const line of lines) {
    if (BOX_DRAWING_RUN.test(line)) return true;
    if (lines.length > 1) {
      if (SYMBOL_ROW.test(line) && /\S/u.test(line)) {
        symbolRows += 1;
        if (symbolRows >= 2 || /\S[ \t]{2,}\S/u.test(line)) return true;
      }
      if (/[ \t]{2,}[∿\u2580-\u259f]{3,}/u.test(line)) return true;
    }
    if (BOX_DRAWING_CHAR.test(line)) {
      boxDrawingLines += 1;
      if (boxDrawingLines >= 2) return true;
    }
    if (!hasAsciiBorder && ASCII_BORDER_LINE.test(line)) {
      hasAsciiBorder = true;
    } else if (!hasAsciiPipeRow && ASCII_PIPE_ROW.test(line)) {
      hasAsciiPipeRow = true;
    }
    if (hasAsciiBorder && hasAsciiPipeRow) return true;
    if (ASCII_TREE_BRANCH.test(line)) {
      asciiTreeLines += 1;
      if (asciiTreeLines >= 2) return true;
    }
  }

  return false;
}

/**
 * Keep ordinary text and CJK labels in runs. Allocate a fixed advance to
 * symbols even when the browser substitutes a different font. Coalesce
 * repeated strokes to avoid one DOM node per column of a long border.
 */
export function splitDiagramRuns(text: string): readonly DiagramTextRun[] | undefined {
  if (!text || text.length > MAX_DIAGRAM_ALIGN_CHARS || !/\P{ASCII}/u.test(text)) return undefined;
  const runs: DiagramTextRun[] = [];
  let start = 0;
  let wide = false;
  for (const { segment, index } of GRAPHEMES.segment(text)) {
    // Limit element count for symbol-dense output such as pixel art.
    if (runs.length > 2048) return undefined;
    const emoji = /\p{Emoji_Presentation}|\ufe0f/u.test(segment);
    const symbol = emoji || DIAGRAM_SYMBOL.test(segment);
    const nextWide = !symbol && WIDE_EAST_ASIAN_CHAR.test(segment);
    if (!symbol && nextWide === wide) continue;
    if (start < index) runs.push({ text: text.slice(start, index), wide });
    wide = nextWide;
    start = index;
    if (symbol) {
      const last = runs.at(-1);
      if (last?.columns && /^[─━═▀▄█░▒▓]$/u.test(segment) && last.text[0] === segment) {
        runs[runs.length - 1] = {
          text: last.text + segment,
          wide: false,
          columns: last.columns + 1,
        };
      } else {
        runs.push({ text: segment, wide: false, columns: emoji ? 2 : 1 });
      }
      start += segment.length;
    }
  }
  if (!runs.length && !wide) return undefined;
  if (start < text.length) runs.push({ text: text.slice(start), wide });
  return runs;
}
