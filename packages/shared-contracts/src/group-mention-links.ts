export function isEscapedAt(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function scanInlineLinkCloseParen(text: string, openParenIndex: number): number {
  let j = openParenIndex + 1;
  while (j < text.length && (text[j] === " " || text[j] === "\t")) j += 1;
  if (j >= text.length || text[j] === "\n") return -1;
  if (text[j] === ")") return j;

  // 1. Link destination: either `<...>` (angle-bracketed) or bare destination with balanced parens.
  if (text[j] === "<") {
    j += 1;
    let closedAngle = false;
    while (j < text.length) {
      const ch = text[j];
      if (ch === "\n") return -1;
      if (ch === "<" && !isEscapedAt(text, j)) return -1;
      if (ch === ">" && !isEscapedAt(text, j)) {
        j += 1;
        closedAngle = true;
        break;
      }
      j += 1;
    }
    if (!closedAngle) return -1;
  } else {
    let parenDepth = 0;
    const destStart = j;
    while (j < text.length) {
      const ch = text[j];
      if (ch === "\n") return -1;
      if (ch === " " || ch === "\t") {
        if (parenDepth !== 0) return -1;
        break;
      }
      if (ch === "(" && !isEscapedAt(text, j)) {
        parenDepth += 1;
      } else if (ch === ")" && !isEscapedAt(text, j)) {
        if (parenDepth === 0) return j > destStart ? j : -1;
        parenDepth -= 1;
      }
      j += 1;
    }
    if (j === destStart || parenDepth !== 0) return -1;
  }

  // 2. Optional whitespace + optional CommonMark link title ("...", '...', or (...)) + closing ')'.
  const spaceStart = j;
  while (j < text.length && (text[j] === " " || text[j] === "\t")) j += 1;
  if (j >= text.length || text[j] === "\n") return -1;
  if (text[j] === ")") return j;

  const hadSpace = j > spaceStart;
  const openTitle = text[j];
  if (!hadSpace || (openTitle !== '"' && openTitle !== "'" && openTitle !== "(")) return -1;
  const closeTitle = openTitle === "(" ? ")" : openTitle;
  j += 1;
  let closedTitle = false;
  while (j < text.length) {
    const ch = text[j];
    if (ch === "\n") return -1;
    if (openTitle === "(" && ch === "(" && !isEscapedAt(text, j)) return -1;
    if (ch === closeTitle && !isEscapedAt(text, j)) {
      j += 1;
      closedTitle = true;
      break;
    }
    j += 1;
  }
  if (!closedTitle) return -1;
  while (j < text.length && (text[j] === " " || text[j] === "\t")) j += 1;
  return j < text.length && text[j] === ")" ? j : -1;
}

function findMarkdownLinkRanges(
  text: string,
): Array<{ readonly start: number; readonly end: number }> {
  const ranges: Array<{ readonly start: number; readonly end: number }> = [];
  const openBrackets: Array<{
    readonly index: number;
    readonly isImage: boolean;
    active: boolean;
  }> = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\n") {
      openBrackets.length = 0;
      continue;
    }
    if (ch === "[" && !isEscapedAt(text, i)) {
      const isImage = i > 0 && text[i - 1] === "!" && !isEscapedAt(text, i - 1);
      openBrackets.push({ index: i, isImage, active: true });
      continue;
    }
    if (ch === "]" && !isEscapedAt(text, i) && openBrackets.length > 0) {
      const opener = openBrackets.pop()!;
      if (!opener.active || text[i + 1] !== "(") continue;
      const closeParen = scanInlineLinkCloseParen(text, i + 1);
      if (closeParen >= i + 2) {
        const start = opener.isImage ? opener.index - 1 : opener.index;
        // A linked image can contain an already matched inner range.
        while (ranges.length && ranges.at(-1)!.start >= start) ranges.pop();
        ranges.push({ start, end: closeParen + 1 });
        // CommonMark 0.31.2 §6.3 forbids links inside links: once a real non-image link closes,
        // deactivate any enclosing non-image bracket openers so prose before the inner link stays active.
        if (!opener.isImage) {
          for (const outer of openBrackets) {
            if (!outer.isImage) outer.active = false;
          }
        }
        i = closeParen;
      }
    }
  }
  return ranges;
}

/** Mask ordinary Markdown links and images without changing UTF-16 offsets. */
export function maskGroupMentionLinks(text: string): string {
  if (!text.includes("](")) return text;
  let cursor = 0;
  let output = "";
  for (const { start, end } of findMarkdownLinkRanges(text)) {
    output += text.slice(cursor, start) + " ".repeat(end - start);
    cursor = end;
  }
  return output + text.slice(cursor);
}
