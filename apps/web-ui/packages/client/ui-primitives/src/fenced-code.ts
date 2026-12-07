/** Pure fenced Markdown code-block parsing for sent user message bubbles. */

export type FencedCodePart =
  | {
      readonly kind: "text";
      readonly text: string;
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly kind: "code";
      readonly language: string;
      readonly code: string;
      readonly start: number;
      readonly end: number;
    };

interface TextLine {
  readonly content: string;
  readonly start: number;
  readonly end: number;
}

const OPEN_FENCE_RE = /^(`{3,})([^\r\n`]*)$/u;
const CLOSE_FENCE_RE = /^(`{3,})[ \t]*$/u;

function splitLinesWithOffsets(text: string): TextLine[] {
  const lines: TextLine[] = [];
  let start = 0;
  while (start <= text.length) {
    const nl = text.indexOf("\n", start);
    const rawEnd = nl === -1 ? text.length : nl;
    const contentEnd = rawEnd > start && text.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
    lines.push({
      content: text.slice(start, contentEnd),
      start,
      end: rawEnd,
    });
    if (nl === -1) break;
    start = nl + 1;
  }
  return lines;
}

/**
 * Partition text into contiguous prose and closed backtick-fenced code blocks.
 * Unclosed opening fences stay plain prose; part ranges strictly cover `[0, text.length)`.
 */
export function parseFencedCodeBlocks(text: string): FencedCodePart[] {
  if (text === "" || !text.includes("```")) {
    return text === "" ? [] : [{ kind: "text", text, start: 0, end: text.length }];
  }
  const lines = splitLinesWithOffsets(text);
  const closeLengths = new Int32Array(lines.length);
  for (let idx = 0; idx < lines.length; idx += 1) {
    const close = CLOSE_FENCE_RE.exec(lines[idx]!.content);
    if (close !== null) closeLengths[idx] = close[1]!.length;
  }
  const maxCloseAfter = new Int32Array(lines.length);
  for (let idx = lines.length - 2; idx >= 0; idx -= 1) {
    maxCloseAfter[idx] = Math.max(closeLengths[idx + 1]!, maxCloseAfter[idx + 1]!);
  }
  const parts: FencedCodePart[] = [];
  let textStart = 0;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const open = OPEN_FENCE_RE.exec(line.content);
    if (open !== null && maxCloseAfter[i]! >= open[1]!.length) {
      const fenceLength = open[1]!.length;
      let closeIndex = -1;
      for (let j = i + 1; j < lines.length; j += 1) {
        if (closeLengths[j]! >= fenceLength) {
          closeIndex = j;
          break;
        }
      }
      if (closeIndex !== -1) {
        if (line.start > textStart) {
          parts.push({
            kind: "text",
            text: text.slice(textStart, line.start),
            start: textStart,
            end: line.start,
          });
        }
        const closeLine = lines[closeIndex]!;
        const codeLines: string[] = [];
        for (let k = i + 1; k < closeIndex; k += 1) {
          codeLines.push(lines[k]!.content);
        }
        parts.push({
          kind: "code",
          language: open[2]!.trim(),
          code: codeLines.join("\n"),
          start: line.start,
          end: closeLine.end,
        });
        textStart = closeLine.end;
        i = closeIndex + 1;
        continue;
      }
    }
    i += 1;
  }

  if (textStart < text.length) {
    parts.push({
      kind: "text",
      text: text.slice(textStart),
      start: textStart,
      end: text.length,
    });
  }
  return parts;
}

/**
 * Strip at most one structural line break connecting a prose segment to adjacent code blocks.
 */
export function trimCodeAdjacentNewlines(
  text: string,
  prevIsCode: boolean,
  nextIsCode: boolean,
): string {
  if (prevIsCode && nextIsCode && (text === "\n" || text === "\r\n")) return "";
  let start = 0;
  let end = text.length;
  if (prevIsCode) {
    if (text.startsWith("\r\n")) start = 2;
    else if (text.startsWith("\n")) start = 1;
  }
  if (nextIsCode && end > start) {
    if (end - start >= 2 && text.slice(end - 2, end) === "\r\n") end -= 2;
    else if (text.charCodeAt(end - 1) === 10) end -= 1;
  }
  return text.slice(start, end);
}
