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
const WIDE_EAST_ASIAN_SPLIT =
  /([\u3000-\u303F\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFE30-\uFE6F\uFF01-\uFF60\uFFE0-\uFFE6]+)/u;

/** Character cap for per-run CJK width alignment spans to keep huge blocks fast. */
export const MAX_DIAGRAM_ALIGN_CHARS = 16_000;

/** One contiguous slice of diagram text, tagged by whether it occupies 2ch per char. */
export interface DiagramTextRun {
  readonly text: string;
  readonly wide: boolean;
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

  for (const line of lines) {
    if (BOX_DRAWING_RUN.test(line)) return true;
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
 * Split plain diagram text into narrow (`1ch`) and East Asian wide (`2ch`) runs
 * so mixed CJK/ASCII boxes stay vertically aligned without `inline-block` copy
 * artifacts. Returns `undefined` when no wide characters are present or when
 * the input exceeds {@link MAX_DIAGRAM_ALIGN_CHARS}.
 */
export function splitWideDiagramRuns(text: string): readonly DiagramTextRun[] | undefined {
  if (
    text.length === 0 ||
    text.length > MAX_DIAGRAM_ALIGN_CHARS ||
    !WIDE_EAST_ASIAN_CHAR.test(text)
  ) {
    return undefined;
  }
  const parts = text.split(WIDE_EAST_ASIAN_SPLIT);
  const runs: DiagramTextRun[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (part === undefined || part === "") continue;
    runs.push({ text: part, wide: index % 2 === 1 });
  }
  return runs;
}
