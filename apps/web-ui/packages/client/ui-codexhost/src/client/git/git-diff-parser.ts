/**
 * Pure TypeScript unified-diff parser, word-level LCS diffing, side-by-side row builder,
 * and on-demand context expansion utilities. Zero third-party dependencies.
 */

export type DiffLineKind = "context" | "add" | "del";

export interface DiffWordRange {
  readonly start: number;
  readonly end: number;
}

export interface DiffLine {
  readonly kind: DiffLineKind;
  readonly oldLine: number | null;
  readonly newLine: number | null;
  readonly text: string;
  readonly noNewline?: boolean;
}

export interface AnnotatedDiffLine extends DiffLine {
  readonly wordRanges: readonly DiffWordRange[];
}

export interface DiffHunk {
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  readonly header: string;
  readonly sectionHeading: string;
  readonly lines: readonly DiffLine[];
}

export interface WordDiffResult {
  readonly oldRanges: readonly DiffWordRange[];
  readonly newRanges: readonly DiffWordRange[];
  readonly skipped: boolean;
}

export interface SplitDiffCell {
  readonly kind: DiffLineKind;
  readonly lineNumber: number;
  readonly text: string;
  readonly wordRanges: readonly DiffWordRange[];
  readonly noNewline?: boolean;
}

export interface SplitDiffRow {
  readonly left: SplitDiffCell | null;
  readonly right: SplitDiffCell | null;
}

export interface ContextGap {
  readonly id: string;
  readonly oldStart: number; // 1-based inclusive
  readonly oldEnd: number; // 1-based inclusive
  readonly newStart: number; // 1-based inclusive
  readonly newEnd: number; // 1-based inclusive
  readonly lineCount: number;
  readonly position: "start" | "between" | "end";
}

export interface ExpandContextRangeOptions {
  readonly oldLines?: readonly string[];
  readonly newLines?: readonly string[];
  readonly oldStart: number; // 1-based inclusive start of the gap
  readonly oldEnd: number; // 1-based inclusive end of the gap
  readonly newStart: number; // 1-based inclusive start of the gap
  readonly newEnd: number; // 1-based inclusive end of the gap
  readonly count?: number; // step size for "up" or "down"; ignored for "all"
  readonly direction?: "down" | "up" | "all";
}

export interface ExpandedContextRangeResult {
  readonly lines: readonly DiffLine[];
  readonly remaining: {
    readonly oldStart: number;
    readonly oldEnd: number;
    readonly newStart: number;
    readonly newEnd: number;
    readonly lineCount: number;
  } | null;
}

/** Skip word-level diff when either line exceeds this character length to prevent UI stalls. */
export const MAX_WORD_DIFF_LINE_LENGTH = 2000;

/** Cap DP cell count (`m * n`) for token LCS; beyond this, highlight the trimmed changed span. */
const MAX_WORD_DIFF_DP_CELLS = 40_000;

/** Default number of context lines revealed per incremental expand click. */
export const DEFAULT_EXPAND_STEP = 20;

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/**
 * Split full file content into 1-based-indexable content lines.
 * A single trailing newline terminates the final line rather than creating an extra empty line.
 */
export function splitContentLines(content: string): string[] {
  if (content === "") return [];
  const normalized = content.replace(/\r\n/g, "\n");
  const trimmed = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  return trimmed.split("\n");
}

/**
 * Parse a standard `git diff` unified patch into structured hunks with accurate old/new line numbers.
 */
export function parseUnifiedPatch(patch: string): DiffHunk[] {
  if (!patch) return [];
  const rawLines = patch.replace(/\r\n/g, "\n").split("\n");
  const hunks: DiffHunk[] = [];

  let current: {
    oldStart: number;
    oldLines: number;
    newStart: number;
    newLines: number;
    header: string;
    sectionHeading: string;
    lines: DiffLine[];
    oldCursor: number;
    newCursor: number;
    seenOld: number;
    seenNew: number;
  } | null = null;

  const flush = () => {
    if (current === null) return;
    hunks.push({
      oldStart: current.oldStart,
      oldLines: current.oldLines,
      newStart: current.newStart,
      newLines: current.newLines,
      header: current.header,
      sectionHeading: current.sectionHeading,
      lines: current.lines,
    });
    current = null;
  };

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (line === undefined) continue;

    const headerMatch = HUNK_HEADER_RE.exec(line);
    if (headerMatch !== null) {
      flush();
      const oldStart = Number(headerMatch[1]);
      const oldLines = headerMatch[2] === undefined ? 1 : Number(headerMatch[2]);
      const newStart = Number(headerMatch[3]);
      const newLines = headerMatch[4] === undefined ? 1 : Number(headerMatch[4]);
      const sectionHeading = (headerMatch[5] ?? "").trim();
      current = {
        oldStart,
        oldLines,
        newStart,
        newLines,
        header: line,
        sectionHeading,
        lines: [],
        oldCursor: oldStart,
        newCursor: newStart,
        seenOld: 0,
        seenNew: 0,
      };
      continue;
    }

    if (current === null) continue;

    // Stop collecting if a new file header starts inside a multi-file patch.
    if (line.startsWith("diff --git ")) {
      flush();
      continue;
    }

    if (line.startsWith("\\")) {
      const prev = current.lines[current.lines.length - 1];
      if (prev !== undefined) {
        current.lines[current.lines.length - 1] = { ...prev, noNewline: true };
      }
      continue;
    }

    if (line.startsWith("+")) {
      if (current.seenNew >= current.newLines && current.seenOld >= current.oldLines) {
        flush();
        continue;
      }
      current.lines.push({
        kind: "add",
        oldLine: null,
        newLine: current.newCursor++,
        text: line.slice(1),
      });
      current.seenNew += 1;
      continue;
    }

    if (line.startsWith("-")) {
      if (current.seenOld >= current.oldLines && current.seenNew >= current.newLines) {
        flush();
        continue;
      }
      current.lines.push({
        kind: "del",
        oldLine: current.oldCursor++,
        newLine: null,
        text: line.slice(1),
      });
      current.seenOld += 1;
      continue;
    }

    if (line.startsWith(" ")) {
      current.lines.push({
        kind: "context",
        oldLine: current.oldCursor++,
        newLine: current.newCursor++,
        text: line.slice(1),
      });
      current.seenOld += 1;
      current.seenNew += 1;
      continue;
    }

    // Some diff producers strip the leading space on blank context lines.
    if (line === "" && current.seenOld < current.oldLines && current.seenNew < current.newLines) {
      current.lines.push({
        kind: "context",
        oldLine: current.oldCursor++,
        newLine: current.newCursor++,
        text: "",
      });
      current.seenOld += 1;
      current.seenNew += 1;
    }
  }

  flush();
  return hunks;
}

interface WordToken {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

/**
 * Split a line into fine-grained word tokens:
 * - ASCII identifiers/numbers stay whole words
 * - Horizontal whitespace runs stay together
 * - Individual punctuation marks & non-ASCII/CJK characters are single tokens
 */
const TOKEN_RE = /[A-Za-z0-9_]+|[ \t]+|\S/gu;

function tokenizeWords(text: string): WordToken[] {
  const tokens: WordToken[] = [];
  for (const match of text.matchAll(TOKEN_RE)) {
    const start = match.index;
    const value = match[0];
    tokens.push({ text: value, start, end: start + value.length });
  }
  return tokens;
}

function mergeAdjacentRanges(ranges: DiffWordRange[]): DiffWordRange[] {
  if (ranges.length <= 1) return ranges;
  const merged: DiffWordRange[] = [ranges[0]!];
  for (let i = 1; i < ranges.length; i++) {
    const next = ranges[i]!;
    const prev = merged[merged.length - 1]!;
    if (next.start <= prev.end) {
      merged[merged.length - 1] = { start: prev.start, end: Math.max(prev.end, next.end) };
    } else {
      merged.push(next);
    }
  }
  return merged;
}

/**
 * Compute token-level LCS diff ranges for a paired deleted/added line.
 * Skips lines exceeding `MAX_WORD_DIFF_LINE_LENGTH` to keep rendering responsive.
 */
export function computeWordDiff(oldText: string, newText: string): WordDiffResult {
  if (oldText.length > MAX_WORD_DIFF_LINE_LENGTH || newText.length > MAX_WORD_DIFF_LINE_LENGTH) {
    return { oldRanges: [], newRanges: [], skipped: true };
  }

  if (oldText === newText) {
    return { oldRanges: [], newRanges: [], skipped: false };
  }

  if (oldText.length === 0) {
    return {
      oldRanges: [],
      newRanges: [{ start: 0, end: newText.length }],
      skipped: false,
    };
  }

  if (newText.length === 0) {
    return {
      oldRanges: [{ start: 0, end: oldText.length }],
      newRanges: [],
      skipped: false,
    };
  }

  const oldTokens = tokenizeWords(oldText);
  const newTokens = tokenizeWords(newText);

  // Trim shared prefix and suffix tokens in O(n) before running LCS DP.
  let prefix = 0;
  const minLen = Math.min(oldTokens.length, newTokens.length);
  while (prefix < minLen && oldTokens[prefix]!.text === newTokens[prefix]!.text) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldTokens[oldTokens.length - 1 - suffix]!.text ===
      newTokens[newTokens.length - 1 - suffix]!.text
  ) {
    suffix += 1;
  }

  const oldMid = oldTokens.slice(prefix, oldTokens.length - suffix);
  const newMid = newTokens.slice(prefix, newTokens.length - suffix);
  const m = oldMid.length;
  const n = newMid.length;

  if (m === 0 && n === 0) {
    return { oldRanges: [], newRanges: [], skipped: false };
  }

  if (m === 0) {
    return {
      oldRanges: [],
      newRanges: [{ start: newMid[0]!.start, end: newMid[n - 1]!.end }],
      skipped: false,
    };
  }

  if (n === 0) {
    return {
      oldRanges: [{ start: oldMid[0]!.start, end: oldMid[m - 1]!.end }],
      newRanges: [],
      skipped: false,
    };
  }

  // Fallback for unusually token-dense lines: highlight the entire changed middle region.
  if (m * n > MAX_WORD_DIFF_DP_CELLS) {
    return {
      oldRanges: [{ start: oldMid[0]!.start, end: oldMid[m - 1]!.end }],
      newRanges: [{ start: newMid[0]!.start, end: newMid[n - 1]!.end }],
      skipped: false,
    };
  }

  const cols = n + 1;
  const dp = new Int32Array((m + 1) * cols);
  for (let i = m - 1; i >= 0; i--) {
    const oldTok = oldMid[i]!.text;
    const rowOffset = i * cols;
    const nextRowOffset = (i + 1) * cols;
    for (let j = n - 1; j >= 0; j--) {
      if (oldTok === newMid[j]!.text) {
        dp[rowOffset + j] = dp[nextRowOffset + j + 1]! + 1;
      } else {
        const down = dp[nextRowOffset + j]!;
        const right = dp[rowOffset + j + 1]!;
        dp[rowOffset + j] = down >= right ? down : right;
      }
    }
  }

  const oldChanged: DiffWordRange[] = [];
  const newChanged: DiffWordRange[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (oldMid[i]!.text === newMid[j]!.text) {
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!) {
      oldChanged.push({ start: oldMid[i]!.start, end: oldMid[i]!.end });
      i += 1;
    } else {
      newChanged.push({ start: newMid[j]!.start, end: newMid[j]!.end });
      j += 1;
    }
  }
  while (i < m) {
    oldChanged.push({ start: oldMid[i]!.start, end: oldMid[i]!.end });
    i += 1;
  }
  while (j < n) {
    newChanged.push({ start: newMid[j]!.start, end: newMid[j]!.end });
    j += 1;
  }

  return {
    oldRanges: mergeAdjacentRanges(oldChanged),
    newRanges: mergeAdjacentRanges(newChanged),
    skipped: false,
  };
}

/**
 * Annotate a hunk's lines with inline word-diff ranges by pairing contiguous del/add blocks.
 * Used by Unified view so single-column diffs also get crisp inline word highlights.
 */
export function annotateHunkWordDiffs(hunk: DiffHunk): AnnotatedDiffLine[] {
  const result: AnnotatedDiffLine[] = [];
  const lines = hunk.lines;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.kind !== "del") {
      result.push({ ...line, wordRanges: [] });
      i += 1;
      continue;
    }

    const delStart = i;
    while (i < lines.length && lines[i]!.kind === "del") i += 1;
    const delEnd = i;

    const addStart = i;
    while (i < lines.length && lines[i]!.kind === "add") i += 1;
    const addEnd = i;

    const delCount = delEnd - delStart;
    const addCount = addEnd - addStart;
    const pairCount = Math.min(delCount, addCount);

    const delRanges: (readonly DiffWordRange[])[] = new Array(delCount).fill([]);
    const addRanges: (readonly DiffWordRange[])[] = new Array(addCount).fill([]);

    for (let p = 0; p < pairCount; p++) {
      const diff = computeWordDiff(lines[delStart + p]!.text, lines[addStart + p]!.text);
      delRanges[p] = diff.oldRanges;
      addRanges[p] = diff.newRanges;
    }

    for (let d = 0; d < delCount; d++) {
      result.push({ ...lines[delStart + d]!, wordRanges: delRanges[d]! });
    }
    for (let a = 0; a < addCount; a++) {
      result.push({ ...lines[addStart + a]!, wordRanges: addRanges[a]! });
    }
  }

  return result;
}

/**
 * Align a unified hunk into side-by-side (Split) rows.
 * Contiguous deletion blocks followed by addition blocks are paired row-by-row with
 * word-level diff ranges; surplus lines on either side are padded with `null` slots.
 */
export function buildSplitRows(hunk: DiffHunk): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  const lines = hunk.lines;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.kind === "context") {
      rows.push({
        left: {
          kind: "context",
          lineNumber: line.oldLine ?? 0,
          text: line.text,
          wordRanges: [],
          ...(line.noNewline ? { noNewline: true } : {}),
        },
        right: {
          kind: "context",
          lineNumber: line.newLine ?? 0,
          text: line.text,
          wordRanges: [],
          ...(line.noNewline ? { noNewline: true } : {}),
        },
      });
      i += 1;
      continue;
    }

    if (line.kind === "add") {
      rows.push({
        left: null,
        right: {
          kind: "add",
          lineNumber: line.newLine ?? 0,
          text: line.text,
          wordRanges: [],
          ...(line.noNewline ? { noNewline: true } : {}),
        },
      });
      i += 1;
      continue;
    }

    // Collect contiguous deletions followed immediately by contiguous additions.
    const delBlock: DiffLine[] = [];
    while (i < lines.length && lines[i]!.kind === "del") {
      delBlock.push(lines[i]!);
      i += 1;
    }
    const addBlock: DiffLine[] = [];
    while (i < lines.length && lines[i]!.kind === "add") {
      addBlock.push(lines[i]!);
      i += 1;
    }

    const maxCount = Math.max(delBlock.length, addBlock.length);
    for (let idx = 0; idx < maxCount; idx++) {
      const delLine = delBlock[idx];
      const addLine = addBlock[idx];
      if (delLine !== undefined && addLine !== undefined) {
        const wordDiff = computeWordDiff(delLine.text, addLine.text);
        rows.push({
          left: {
            kind: "del",
            lineNumber: delLine.oldLine ?? 0,
            text: delLine.text,
            wordRanges: wordDiff.oldRanges,
            ...(delLine.noNewline ? { noNewline: true } : {}),
          },
          right: {
            kind: "add",
            lineNumber: addLine.newLine ?? 0,
            text: addLine.text,
            wordRanges: wordDiff.newRanges,
            ...(addLine.noNewline ? { noNewline: true } : {}),
          },
        });
      } else if (delLine !== undefined) {
        rows.push({
          left: {
            kind: "del",
            lineNumber: delLine.oldLine ?? 0,
            text: delLine.text,
            wordRanges: [],
            ...(delLine.noNewline ? { noNewline: true } : {}),
          },
          right: null,
        });
      } else if (addLine !== undefined) {
        rows.push({
          left: null,
          right: {
            kind: "add",
            lineNumber: addLine.newLine ?? 0,
            text: addLine.text,
            wordRanges: [],
            ...(addLine.noNewline ? { noNewline: true } : {}),
          },
        });
      }
    }
  }

  return rows;
}

/**
 * Compute collapsible context gaps before the first hunk, between consecutive hunks,
 * and after the final hunk when file contents are available.
 */
export function computeContextGaps(
  hunks: readonly DiffHunk[],
  oldLineCount: number,
  newLineCount: number,
): {
  readonly beforeFirst: ContextGap | null;
  readonly between: readonly (ContextGap | null)[];
  readonly afterLast: ContextGap | null;
} {
  if (hunks.length === 0) {
    return { beforeFirst: null, between: [], afterLast: null };
  }

  const first = hunks[0]!;
  let beforeFirst: ContextGap | null = null;
  if (first.oldStart > 1 && first.newStart > 1 && (oldLineCount > 0 || newLineCount > 0)) {
    const oldEnd = Math.min(first.oldStart - 1, oldLineCount || first.oldStart - 1);
    const newEnd = Math.min(first.newStart - 1, newLineCount || first.newStart - 1);
    const lineCount = Math.min(oldEnd, newEnd);
    if (lineCount > 0) {
      beforeFirst = {
        id: "before-0",
        oldStart: 1,
        oldEnd: lineCount,
        newStart: 1,
        newEnd: lineCount,
        lineCount,
        position: "start",
      };
    }
  }

  const between: (ContextGap | null)[] = [];
  for (let i = 0; i < hunks.length - 1; i++) {
    const prev = hunks[i]!;
    const next = hunks[i + 1]!;
    const prevOldEnd = prev.oldLines > 0 ? prev.oldStart + prev.oldLines - 1 : prev.oldStart;
    const prevNewEnd = prev.newLines > 0 ? prev.newStart + prev.newLines - 1 : prev.newStart;
    const oldStart = prevOldEnd + 1;
    const oldEnd = next.oldStart - 1;
    const newStart = prevNewEnd + 1;
    const newEnd = next.newStart - 1;
    const oldCount = oldEnd - oldStart + 1;
    const newCount = newEnd - newStart + 1;
    const lineCount = Math.min(oldCount, newCount);
    if (lineCount > 0 && (oldLineCount > 0 || newLineCount > 0)) {
      between.push({
        id: `between-${i}-${i + 1}`,
        oldStart,
        oldEnd: oldStart + lineCount - 1,
        newStart,
        newEnd: newStart + lineCount - 1,
        lineCount,
        position: "between",
      });
    } else {
      between.push(null);
    }
  }

  const last = hunks[hunks.length - 1]!;
  let afterLast: ContextGap | null = null;
  if (last.oldLines > 0 && last.newLines > 0 && (oldLineCount > 0 || newLineCount > 0)) {
    const oldStart = last.oldStart + last.oldLines;
    const newStart = last.newStart + last.newLines;
    const maxOld = oldLineCount > 0 ? oldLineCount - oldStart + 1 : Number.POSITIVE_INFINITY;
    const maxNew = newLineCount > 0 ? newLineCount - newStart + 1 : Number.POSITIVE_INFINITY;
    const lineCount = Math.min(maxOld, maxNew);
    if (Number.isFinite(lineCount) && lineCount > 0) {
      afterLast = {
        id: `after-${hunks.length - 1}`,
        oldStart,
        oldEnd: oldStart + lineCount - 1,
        newStart,
        newEnd: newStart + lineCount - 1,
        lineCount,
        position: "end",
      };
    }
  }

  return { beforeFirst, between, afterLast };
}

/**
 * Expand a slice of collapsed context lines from a gap using available `oldLines` / `newLines`.
 * Supports incremental `"down"` (from top of gap), `"up"` (from bottom of gap), and `"all"`.
 */
export function expandContextRange(options: ExpandContextRangeOptions): ExpandedContextRangeResult {
  const {
    oldLines,
    newLines,
    oldStart,
    oldEnd,
    newStart,
    newEnd,
    count = DEFAULT_EXPAND_STEP,
    direction = "all",
  } = options;

  const sourceOld = oldLines ?? [];
  const sourceNew = newLines ?? [];
  if (sourceOld.length === 0 && sourceNew.length === 0) {
    return { lines: [], remaining: null };
  }

  // Clamp requested bounds to the available file lines.
  const clampedOldStart = Math.max(1, oldStart);
  const clampedNewStart = Math.max(1, newStart);
  const maxOldEnd = sourceOld.length > 0 ? Math.min(oldEnd, sourceOld.length) : oldEnd;
  const maxNewEnd = sourceNew.length > 0 ? Math.min(newEnd, sourceNew.length) : newEnd;

  const availableOld = maxOldEnd - clampedOldStart + 1;
  const availableNew = maxNewEnd - clampedNewStart + 1;
  const totalAvailable = Math.min(availableOld, availableNew);

  if (totalAvailable <= 0) {
    return { lines: [], remaining: null };
  }

  const effectiveCount =
    direction === "all" ? totalAvailable : Math.min(totalAvailable, Math.max(0, Math.floor(count)));

  if (effectiveCount <= 0) {
    return {
      lines: [],
      remaining: {
        oldStart: clampedOldStart,
        oldEnd: clampedOldStart + totalAvailable - 1,
        newStart: clampedNewStart,
        newEnd: clampedNewStart + totalAvailable - 1,
        lineCount: totalAvailable,
      },
    };
  }

  const offset = direction === "up" ? totalAvailable - effectiveCount : 0;
  const lines: DiffLine[] = [];

  for (let i = 0; i < effectiveCount; i++) {
    const oldLineNo = clampedOldStart + offset + i;
    const newLineNo = clampedNewStart + offset + i;
    const text =
      (sourceNew.length > 0 ? sourceNew[newLineNo - 1] : undefined) ??
      (sourceOld.length > 0 ? sourceOld[oldLineNo - 1] : undefined) ??
      "";
    lines.push({
      kind: "context",
      oldLine: oldLineNo,
      newLine: newLineNo,
      text,
    });
  }

  const remainingCount = totalAvailable - effectiveCount;
  if (remainingCount <= 0) {
    return { lines, remaining: null };
  }

  if (direction === "up") {
    return {
      lines,
      remaining: {
        oldStart: clampedOldStart,
        oldEnd: clampedOldStart + remainingCount - 1,
        newStart: clampedNewStart,
        newEnd: clampedNewStart + remainingCount - 1,
        lineCount: remainingCount,
      },
    };
  }

  return {
    lines,
    remaining: {
      oldStart: clampedOldStart + effectiveCount,
      oldEnd: clampedOldStart + totalAvailable - 1,
      newStart: clampedNewStart + effectiveCount,
      newEnd: clampedNewStart + totalAvailable - 1,
      lineCount: remainingCount,
    },
  };
}
