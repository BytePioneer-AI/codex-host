/**
 * Pure TypeScript Diff Ribbon geometry, unaligned dual-pane synchronized scroll
 * math, comparison model builder, hunk tri-state staging derivation, and single-hunk
 * unified patch generator.
 *
 * `bandPath`, `bandAt`, and `transferY` are ported from `l0ng-ai/openidea`
 * (`src/features/vcs/diffScroll.ts`, Apache-2.0, Copyright l0ng-ai/openidea,
 * JetBrains s.r.o., and contributors).
 */
import {
  compareLineFragments,
  compareTexts,
  createTextDocument,
  DiffTooBigError,
  findMovedBlocks,
  type ComparisonPolicy,
  type DiffChunk,
  type LineFragment,
  type MovedBlock,
  type Range,
} from "./comparison/index.ts";
import type { DiffWordRange } from "./git-diff-parser.ts";
import type { GitApplyPatchMode } from "./git-workbench-types.ts";

export type DiffSide = "a" | "b";

export type WhitespaceIgnoreMode = "none" | "trim" | "changes" | "all";

export type HighlightGranularity = "words" | "lines" | "none";

export type HunkChangeKind = "added" | "deleted" | "modified";

export type HunkStagingState = "checked" | "unchecked" | "partial";

/** A stretch of both documents in document pixels: unchanged text, or a change. */
export interface ScrollBand {
  readonly a0: number;
  readonly a1: number;
  readonly b0: number;
  readonly b1: number;
  readonly changed: boolean;
}

export interface FragmentExtent {
  readonly a0: number;
  readonly a1: number;
  readonly b0: number;
  readonly b1: number;
}

export interface MovedBlockInfo {
  readonly id: number;
  /** 1-based inclusive line range on old (left) side. */
  readonly startLine1: number;
  readonly endLine1: number;
  /** 1-based inclusive line range on new (right) side. */
  readonly startLine2: number;
  readonly endLine2: number;
}

export interface ComparisonHunk {
  readonly index: number;
  readonly kind: HunkChangeKind;
  /** 0-based half-open line indices `[startLine1, endLine1)` in old document. */
  readonly startLine1: number;
  readonly endLine1: number;
  /** 0-based half-open line indices `[startLine2, endLine2)` in new document. */
  readonly startLine2: number;
  readonly endLine2: number;
  /** If this hunk overlaps a detected moved block on old side. */
  readonly movedOutId?: number;
  /** If this hunk overlaps a detected moved block on new side. */
  readonly movedInId?: number;
  /** Line-level fragment offsets from comparison engine. */
  readonly fragment: LineFragment;
}

export interface UnchangedFoldRegion {
  readonly id: string;
  /** 0-based half-open line range hidden on left side. */
  readonly startLine1: number;
  readonly endLine1: number;
  /** 0-based half-open line range hidden on right side. */
  readonly startLine2: number;
  readonly endLine2: number;
  readonly lineCount: number;
}

export interface ComparisonModel {
  readonly oldLines: readonly string[];
  readonly newLines: readonly string[];
  readonly oldHasTrailingNewline: boolean;
  readonly newHasTrailingNewline: boolean;
  readonly hunks: readonly ComparisonHunk[];
  readonly movedBlocks: readonly MovedBlockInfo[];
  readonly folds: readonly UnchangedFoldRegion[];
  /** 1-based line number -> inline highlight ranges on old (left) side. */
  readonly oldWordRanges: ReadonlyMap<number, readonly DiffWordRange[]>;
  /** 1-based line number -> inline highlight ranges on new (right) side. */
  readonly newWordRanges: ReadonlyMap<number, readonly DiffWordRange[]>;
}

export interface HunkStagingInfo {
  readonly state: HunkStagingState;
  /** 0-based half-open line range inside `indexLines` corresponding to this hunk. */
  readonly indexStart: number;
  readonly indexEnd: number;
}

/* ── SVG Bezier Ribbon Geometry & Unaligned Sync Scroll (OpenIdea / IntelliJ) ── */

/**
 * Cubic Bezier divider band connecting `[a0, a1]` on the left edge (`x = 0`)
 * to `[b0, b1]` on the right edge (`x = w`).
 */
export function bandPath(w: number, a0: number, a1: number, b0: number, b1: number): string {
  // An empty side (pure insertion or pure deletion) renders as a 2px sliver on its boundary.
  let leftTop = a0;
  let leftBottom = a1;
  let rightTop = b0;
  let rightBottom = b1;
  if (leftBottom - leftTop < 2) {
    leftTop = a0 - 1;
    leftBottom = a0 + 1;
  }
  if (rightBottom - rightTop < 2) {
    rightTop = b0 - 1;
    rightBottom = b0 + 1;
  }
  const c1 = w * 0.3;
  const c2 = w * 0.7;
  return `M0 ${leftTop}C${c1} ${leftTop} ${c2} ${rightTop} ${w} ${rightTop}L${w} ${rightBottom}C${c2} ${rightBottom} ${c1} ${leftBottom} 0 ${leftBottom}Z`;
}

function firstIndex(n: number, past: (i: number) => boolean): number {
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (past(mid)) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/**
 * The stretch of both documents around document-space `y` of side `from`:
 * either an unchanged stretch or a changed hunk band.
 */
export function bandAt(
  extents: readonly FragmentExtent[],
  endA: number,
  endB: number,
  y: number,
  from: DiffSide,
): ScrollBand {
  const next = firstIndex(extents.length, (i) => {
    const ext = extents[i]!;
    return (from === "a" ? ext.a0 : ext.b0) > y;
  });
  let a = 0;
  let b = 0;
  const prev = extents[next - 1];
  if (prev) {
    if (y < (from === "a" ? prev.a1 : prev.b1)) {
      return { a0: prev.a0, a1: prev.a1, b0: prev.b0, b1: prev.b1, changed: true };
    }
    a = prev.a1;
    b = prev.b1;
  }
  const curr = extents[next];
  return curr
    ? { a0: a, a1: curr.a0, b0: b, b1: curr.b0, changed: false }
    : { a0: a, a1: endA, b0: b, b1: endB, changed: false };
}

/**
 * Maps document-space `y` on `from` side to the corresponding `y` on the opposite side:
 * unchanged stretches interpolate proportionally; inside a changed hunk, the follower
 * tracks 1:1 and waits at the end of its shorter side.
 */
export function transferY(bands: readonly ScrollBand[], y: number, from: DiffSide): number {
  const fromA = from === "a";
  const band = bands.find((b) => y < (fromA ? b.a1 : b.b1)) ?? bands[bands.length - 1];
  if (!band) return y;
  const [m0, m1, s0, s1] = fromA
    ? [band.a0, band.a1, band.b0, band.b1]
    : [band.b0, band.b1, band.a0, band.a1];
  if (band.changed) {
    return Math.min(s0 + Math.max(0, y - m0), s1);
  }
  return m1 > m0 ? s0 + ((y - m0) * (s1 - s0)) / (m1 - m0) : s0;
}

/**
 * Compute synchronized scrollTop for the follower pane anchored 1/3 down the master viewport.
 */
export function computeFollowScrollTop(params: {
  readonly masterScrollTop: number;
  readonly masterClientHeight: number;
  readonly slaveScrollHeight: number;
  readonly slaveClientHeight: number;
  readonly extents: readonly FragmentExtent[];
  readonly endA: number;
  readonly endB: number;
  readonly from: DiffSide;
}): number {
  const {
    masterScrollTop,
    masterClientHeight,
    slaveScrollHeight,
    slaveClientHeight,
    extents,
    endA,
    endB,
    from,
  } = params;
  const anchor = masterClientHeight / 3;
  const at = masterScrollTop + anchor;
  const band = bandAt(extents, endA, endB, at, from);
  const mapped = transferY([band], at, from);
  const maxScroll = Math.max(0, slaveScrollHeight - slaveClientHeight);
  return Math.max(0, Math.min(mapped - anchor, maxScroll));
}

/* ── Line Splitting & Comparison Model Builder ──────────────────────────────── */

export interface SplitDocumentResult {
  readonly lines: readonly string[];
  /** Lines with `\r` preserved (only a single trailing `\n` stripped) for `git apply` patching. */
  readonly rawLines: readonly string[];
  readonly joined: string;
  readonly hasTrailingNewline: boolean;
  readonly lineStarts: readonly number[];
}

export function splitDocumentText(raw: string): SplitDocumentResult {
  if (raw.length === 0) {
    return { lines: [], rawLines: [], joined: "", hasTrailingNewline: false, lineStarts: [] };
  }
  const normalized = raw.replace(/\r\n/g, "\n");
  const hasTrailingNewline = normalized.endsWith("\n");
  const body = hasTrailingNewline ? normalized.slice(0, -1) : normalized;
  const lines = body.split("\n");
  const rawBody = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
  const rawLines = rawBody.split("\n");
  const lineStarts: number[] = [];
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    lineStarts.push(offset);
    offset += lines[i]!.length + 1;
  }
  return { lines, rawLines, joined: body, hasTrailingNewline, lineStarts };
}

function toComparisonPolicy(mode: WhitespaceIgnoreMode): {
  policy: ComparisonPolicy;
  trimChunks: boolean;
} {
  switch (mode) {
    case "trim":
      return { policy: "trim", trimChunks: false };
    case "changes":
      return { policy: "ignore", trimChunks: false };
    case "all":
      return { policy: "ignore", trimChunks: true };
    case "none":
    default:
      return { policy: "default", trimChunks: false };
  }
}

function classifyFragment(f: LineFragment): HunkChangeKind {
  if (f.startLine1 === f.endLine1) return "added";
  if (f.startLine2 === f.endLine2) return "deleted";
  return "modified";
}

function pushWordRange(
  map: Map<number, DiffWordRange[]>,
  lineNumber: number,
  start: number,
  end: number,
): void {
  if (end <= start) return;
  let arr = map.get(lineNumber);
  if (!arr) {
    arr = [];
    map.set(lineNumber, arr);
  }
  const prev = arr[arr.length - 1];
  if (prev && start <= prev.end) {
    arr[arr.length - 1] = { start: prev.start, end: Math.max(prev.end, end) };
  } else {
    arr.push({ start, end });
  }
}

function projectInnerRangesToLines(
  lines: readonly string[],
  lineStarts: readonly number[],
  startLine: number,
  endLine: number,
  fragmentBaseOffset: number,
  ranges: readonly { readonly start: number; readonly end: number }[],
  out: Map<number, DiffWordRange[]>,
): void {
  if (startLine >= endLine || ranges.length === 0) return;
  let lineIdx = startLine;
  for (const r of ranges) {
    const absStart = fragmentBaseOffset + r.start;
    const absEnd = fragmentBaseOffset + r.end;
    if (absEnd <= absStart) continue;
    while (lineIdx < endLine) {
      const lStart = lineStarts[lineIdx]!;
      const lEnd = lStart + lines[lineIdx]!.length;
      if (absStart > lEnd) {
        lineIdx += 1;
        continue;
      }
      if (absEnd <= lStart) break;
      const clampedStart = Math.max(absStart, lStart) - lStart;
      const clampedEnd = Math.min(absEnd, lEnd) - lStart;
      pushWordRange(out, lineIdx + 1, clampedStart, clampedEnd);
      if (absEnd > lEnd) {
        lineIdx += 1;
      } else {
        break;
      }
    }
  }
}

function computeUnchangedFolds(
  oldLineCount: number,
  newLineCount: number,
  hunks: readonly ComparisonHunk[],
  contextLines = 3,
  minFoldLines = 4,
): UnchangedFoldRegion[] {
  if (hunks.length === 0) return [];
  const folds: UnchangedFoldRegion[] = [];

  const maybePushFold = (
    id: string,
    aStart: number,
    aEnd: number,
    bStart: number,
    bEnd: number,
    keepTop: number,
    keepBottom: number,
  ): void => {
    const hiddenAStart = aStart + keepTop;
    const hiddenAEnd = aEnd - keepBottom;
    const hiddenBStart = bStart + keepTop;
    const hiddenBEnd = bEnd - keepBottom;
    const countA = hiddenAEnd - hiddenAStart;
    const countB = hiddenBEnd - hiddenBStart;
    const count = Math.min(countA, countB);
    if (count >= minFoldLines) {
      folds.push({
        id,
        startLine1: hiddenAStart,
        endLine1: hiddenAStart + count,
        startLine2: hiddenBStart,
        endLine2: hiddenBStart + count,
        lineCount: count,
      });
    }
  };

  const first = hunks[0]!;
  maybePushFold("fold-start", 0, first.startLine1, 0, first.startLine2, 0, contextLines);

  for (let i = 0; i < hunks.length - 1; i++) {
    const prev = hunks[i]!;
    const next = hunks[i + 1]!;
    maybePushFold(
      `fold-${i}`,
      prev.endLine1,
      next.startLine1,
      prev.endLine2,
      next.startLine2,
      contextLines,
      contextLines,
    );
  }

  const last = hunks[hunks.length - 1]!;
  maybePushFold(
    "fold-end",
    last.endLine1,
    oldLineCount,
    last.endLine2,
    newLineCount,
    contextLines,
    0,
  );

  return folds;
}

export interface BuildComparisonOptions {
  readonly whitespace?: WhitespaceIgnoreMode;
  readonly granularity?: HighlightGranularity;
  readonly contextLines?: number;
}

export function buildComparisonModel(
  oldRaw: string,
  newRaw: string,
  options: BuildComparisonOptions = {},
): ComparisonModel {
  const whitespace = options.whitespace ?? "none";
  const granularity = options.granularity ?? "words";
  const contextLines = options.contextLines ?? 3;

  const oldDoc = splitDocumentText(oldRaw);
  const newDoc = splitDocumentText(newRaw);
  const oldWordRanges = new Map<number, DiffWordRange[]>();
  const newWordRanges = new Map<number, DiffWordRange[]>();

  if (oldDoc.lines.length === 0 && newDoc.lines.length === 0) {
    return {
      oldLines: [],
      newLines: [],
      oldHasTrailingNewline: oldDoc.hasTrailingNewline,
      newHasTrailingNewline: newDoc.hasTrailingNewline,
      hunks: [],
      movedBlocks: [],
      folds: [],
      oldWordRanges,
      newWordRanges,
    };
  }

  let fragments: LineFragment[];
  if (oldDoc.lines.length === 0) {
    fragments = [
      {
        startLine1: 0,
        endLine1: 0,
        startLine2: 0,
        endLine2: newDoc.lines.length,
        startOffset1: 0,
        endOffset1: 0,
        startOffset2: 0,
        endOffset2: newDoc.joined.length,
        inner: null,
      },
    ];
  } else if (newDoc.lines.length === 0) {
    fragments = [
      {
        startLine1: 0,
        endLine1: oldDoc.lines.length,
        startLine2: 0,
        endLine2: 0,
        startOffset1: 0,
        endOffset1: oldDoc.joined.length,
        startOffset2: 0,
        endOffset2: 0,
        inner: null,
      },
    ];
  } else {
    const { policy, trimChunks } = toComparisonPolicy(whitespace);
    try {
      const compared = compareTexts(oldDoc.joined, newDoc.joined, {
        policy,
        words: granularity === "words",
        trimChunks,
      });
      fragments = compared.fragments;
    } catch (error) {
      if (!(error instanceof DiffTooBigError)) throw error;
      fragments = [
        {
          startLine1: 0,
          endLine1: oldDoc.lines.length,
          startLine2: 0,
          endLine2: newDoc.lines.length,
          startOffset1: 0,
          endOffset1: oldDoc.joined.length,
          startOffset2: 0,
          endOffset2: newDoc.joined.length,
          inner: null,
        },
      ];
    }

    if (
      fragments.length === 0 &&
      whitespace === "none" &&
      oldDoc.hasTrailingNewline !== newDoc.hasTrailingNewline
    ) {
      const lastOld = oldDoc.lines.length - 1;
      const lastNew = newDoc.lines.length - 1;
      fragments = [
        {
          startLine1: lastOld,
          endLine1: oldDoc.lines.length,
          startLine2: lastNew,
          endLine2: newDoc.lines.length,
          startOffset1: oldDoc.lineStarts[lastOld]!,
          endOffset1: oldDoc.joined.length,
          startOffset2: newDoc.lineStarts[lastNew]!,
          endOffset2: newDoc.joined.length,
          inner: [],
        },
      ];
    }
  }

  // Detect moved code blocks on non-trivial files with multiple fragments.
  let rawMoved: readonly MovedBlock[] = [];
  if (oldDoc.lines.length > 0 && newDoc.lines.length > 0 && fragments.length >= 2) {
    const docA = createTextDocument(oldDoc.joined);
    const docB = createTextDocument(newDoc.joined);
    const chunks: DiffChunk[] = fragments.map((f) => ({
      fromA: f.startOffset1,
      toA: f.endOffset1,
      fromB: f.startOffset2,
      toB: f.endOffset2,
    }));
    rawMoved = findMovedBlocks(docA, docB, chunks);
  }

  const movedBlocks: MovedBlockInfo[] = rawMoved.map((m, idx) => {
    const docA = createTextDocument(oldDoc.joined);
    const docB = createTextDocument(newDoc.joined);
    const endLine1 = docA.lineAt(m.toA).number;
    const endLine2 = docB.lineAt(m.toB).number;
    return {
      id: idx,
      startLine1: m.lineA,
      endLine1,
      startLine2: m.lineB,
      endLine2,
    };
  });

  // Populate inline word highlight maps from fragment inner ranges.
  if (granularity === "words") {
    for (const f of fragments) {
      if (!f.inner || f.inner.length === 0) continue;
      if (f.startLine1 < f.endLine1 && f.startLine2 < f.endLine2) {
        projectInnerRangesToLines(
          oldDoc.lines,
          oldDoc.lineStarts,
          f.startLine1,
          f.endLine1,
          f.startOffset1,
          f.inner.map((r: Range) => ({ start: r.start1, end: r.end1 })),
          oldWordRanges,
        );
        projectInnerRangesToLines(
          newDoc.lines,
          newDoc.lineStarts,
          f.startLine2,
          f.endLine2,
          f.startOffset2,
          f.inner.map((r: Range) => ({ start: r.start2, end: r.end2 })),
          newWordRanges,
        );
      }
    }
  }

  const hunks: ComparisonHunk[] = fragments.map((f, index) => {
    let movedOutId: number | undefined;
    let movedInId: number | undefined;
    for (const mb of movedBlocks) {
      // MovedBlockInfo uses 1-based inclusive line numbers; fragment uses 0-based half-open.
      if (f.startLine1 < f.endLine1 && f.startLine1 < mb.endLine1 && f.endLine1 >= mb.startLine1) {
        movedOutId = mb.id;
      }
      if (f.startLine2 < f.endLine2 && f.startLine2 < mb.endLine2 && f.endLine2 >= mb.startLine2) {
        movedInId = mb.id;
      }
    }
    return {
      index,
      kind: classifyFragment(f),
      startLine1: f.startLine1,
      endLine1: f.endLine1,
      startLine2: f.startLine2,
      endLine2: f.endLine2,
      ...(movedOutId !== undefined ? { movedOutId } : {}),
      ...(movedInId !== undefined ? { movedInId } : {}),
      fragment: f,
    };
  });

  const folds = computeUnchangedFolds(
    oldDoc.lines.length,
    newDoc.lines.length,
    hunks,
    contextLines,
  );

  return {
    oldLines: oldDoc.lines,
    newLines: newDoc.lines,
    oldHasTrailingNewline: oldDoc.hasTrailingNewline,
    newHasTrailingNewline: newDoc.hasTrailingNewline,
    hunks,
    movedBlocks,
    folds,
    oldWordRanges,
    newWordRanges,
  };
}

/* ── Three-Way (HEAD ↔ Index ↔ Worktree) Hunk Staging State Derivation ──────── */

function slicesEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Map a 0-based half-open line range `[start1, end1)` in `oldText` to the
 * corresponding 0-based half-open line range `[indexStart, indexEnd)` in `indexText`
 * using the `HEAD -> index` line fragments.
 */
function mapOldRangeToIndex(
  headToIndex: readonly LineFragment[],
  start1: number,
  end1: number,
  oldLineCount: number,
  indexLineCount: number,
): { readonly indexStart: number; readonly indexEnd: number } {
  if (oldLineCount === 0) {
    return { indexStart: 0, indexEnd: indexLineCount };
  }

  // Pure insertion point in HEAD (`start1 === end1`): check if index already has an insertion there.
  if (start1 === end1) {
    let offset = 0;
    for (const f of headToIndex) {
      if (f.startLine1 === start1 && f.endLine1 === start1) {
        return { indexStart: f.startLine2, indexEnd: f.endLine2 };
      }
      if (f.endLine1 <= start1) {
        offset = f.endLine2 - f.endLine1;
        continue;
      }
      if (f.startLine1 < start1 && start1 < f.endLine1) {
        return { indexStart: f.startLine2, indexEnd: f.endLine2 };
      }
      break;
    }
    const pos = Math.max(0, Math.min(indexLineCount, start1 + offset));
    return { indexStart: pos, indexEnd: pos };
  }

  // Non-empty range `[start1, end1)` in HEAD.
  let mappedStart: number | undefined;
  let mappedEnd: number | undefined;
  let offset = 0;

  for (const f of headToIndex) {
    if (f.endLine1 < start1) {
      offset = f.endLine2 - f.endLine1;
      continue;
    }
    if (f.startLine1 > end1) {
      break;
    }
    // Fragment touches or overlaps `[start1, end1)`.
    if (f.endLine1 === start1 && f.startLine1 === start1) {
      // Pure insertion right before `start1`: skip unless nothing else overlaps
      offset = f.endLine2 - f.endLine1;
      continue;
    }
    if (f.startLine1 === end1 && f.endLine1 === end1) {
      // Pure insertion right after `end1`
      break;
    }
    if (mappedStart === undefined) {
      mappedStart = f.startLine1 <= start1 ? f.startLine2 : start1 + offset;
    }
    mappedEnd = f.endLine1 >= end1 ? f.endLine2 : end1 + (f.endLine2 - f.endLine1);
    offset = f.endLine2 - f.endLine1;
  }

  const finalStart = mappedStart ?? start1 + offset;
  const finalEnd = mappedEnd ?? end1 + offset;
  return {
    indexStart: Math.max(0, Math.min(indexLineCount, finalStart)),
    indexEnd: Math.max(
      Math.max(0, Math.min(indexLineCount, finalStart)),
      Math.min(indexLineCount, finalEnd),
    ),
  };
}

/**
 * Derive each hunk's staging checkbox state (`checked` / `unchecked` / `partial`)
 * and its anchor range inside the current Git index.
 */
export function computeHunkStagingStates(
  oldRaw: string,
  indexRaw: string | undefined,
  newRaw: string,
  hunks: readonly ComparisonHunk[],
  fallbackStaged: boolean,
): readonly HunkStagingInfo[] {
  const oldDoc = splitDocumentText(oldRaw);
  const newDoc = splitDocumentText(newRaw);

  if (indexRaw === undefined) {
    const state: HunkStagingState = fallbackStaged ? "checked" : "unchecked";
    return hunks.map((h) => ({
      state,
      indexStart: fallbackStaged ? h.startLine2 : h.startLine1,
      indexEnd: fallbackStaged ? h.endLine2 : h.endLine1,
    }));
  }

  const indexDoc = splitDocumentText(indexRaw);
  const normalizedOld = oldRaw.replace(/\r\n/g, "\n");
  const normalizedIndex = indexRaw.replace(/\r\n/g, "\n");
  const normalizedNew = newRaw.replace(/\r\n/g, "\n");

  if (normalizedIndex === normalizedOld) {
    return hunks.map((h) => ({
      state: "unchecked" as const,
      indexStart: h.startLine1,
      indexEnd: h.endLine1,
    }));
  }

  if (normalizedIndex === normalizedNew) {
    return hunks.map((h) => ({
      state: "checked" as const,
      indexStart: h.startLine2,
      indexEnd: h.endLine2,
    }));
  }

  let headToIndex: readonly LineFragment[];
  if (oldDoc.lines.length === 0 || indexDoc.lines.length === 0) {
    headToIndex = [];
  } else {
    try {
      headToIndex = compareLineFragments(oldDoc.joined, indexDoc.joined, "default");
    } catch (error) {
      if (!(error instanceof DiffTooBigError)) throw error;
      return hunks.map(() => ({
        state: "partial" as const,
        indexStart: 0,
        indexEnd: indexDoc.lines.length,
      }));
    }
  }

  return hunks.map((h) => {
    const mapped = mapOldRangeToIndex(
      headToIndex,
      h.startLine1,
      h.endLine1,
      oldDoc.lines.length,
      indexDoc.lines.length,
    );
    const oldSlice = oldDoc.lines.slice(h.startLine1, h.endLine1);
    const indexSlice = indexDoc.lines.slice(mapped.indexStart, mapped.indexEnd);
    const newSlice = newDoc.lines.slice(h.startLine2, h.endLine2);

    const touchesOldEof = h.endLine1 === oldDoc.lines.length && oldDoc.lines.length > 0;
    const touchesNewEof = h.endLine2 === newDoc.lines.length && newDoc.lines.length > 0;
    const touchesIdxEof = mapped.indexEnd === indexDoc.lines.length && indexDoc.lines.length > 0;

    const eofMatchesNew =
      !touchesNewEof || !touchesIdxEof || indexDoc.hasTrailingNewline === newDoc.hasTrailingNewline;
    const eofMatchesOld =
      !touchesOldEof || !touchesIdxEof || indexDoc.hasTrailingNewline === oldDoc.hasTrailingNewline;

    if (slicesEqual(indexSlice, newSlice) && eofMatchesNew) {
      return { state: "checked" as const, ...mapped };
    }
    if (slicesEqual(indexSlice, oldSlice) && eofMatchesOld) {
      return { state: "unchecked" as const, ...mapped };
    }
    return { state: "partial" as const, ...mapped };
  });
}

/* ── Single-Hunk Unified Patch Generator for `git apply` ────────────────────── */

function formatGitHeaderPath(prefix: "a/" | "b/", relPath: string): string {
  const full = `${prefix}${relPath}`;
  // Quote only if path contains characters that git C-quotes in diff headers.
  if (!/["\\\t\r\n]/u.test(full)) {
    return full;
  }
  const escaped = full
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\t/g, "\\t")
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n");
  return `"${escaped}"`;
}

export interface BuildHunkPatchParams {
  readonly path: string;
  readonly mode: GitApplyPatchMode;
  readonly oldRaw: string;
  readonly indexRaw?: string;
  readonly newRaw: string;
  readonly hunk: ComparisonHunk;
  readonly stagingInfo?: HunkStagingInfo;
  readonly contextLines?: number;
}

/**
 * Construct a single-hunk unified diff patch accepted by backend `gitApi.applyPatch`:
 * - `mode === "stage"`: forward patch applied to index (`git apply --cached --unidiff-zero --recount`)
 * - `mode === "unstage"`: forward patch whose `+` side matches current index and `-` side is HEAD
 *   (applied with `git apply --cached --reverse --unidiff-zero --recount`)
 * - `mode === "revert"`: forward patch whose `+` side matches current worktree and `-` side is HEAD
 *   (applied with `git apply --reverse --unidiff-zero --recount`)
 */
export function buildHunkPatch(params: BuildHunkPatchParams): string | null {
  const { path, mode, oldRaw, indexRaw, newRaw, hunk, stagingInfo, contextLines = 3 } = params;
  const oldDoc = splitDocumentText(oldRaw);
  const newDoc = splitDocumentText(newRaw);
  const effectiveIndexRaw = indexRaw ?? oldRaw;
  const indexDoc = splitDocumentText(effectiveIndexRaw);

  const oldSlice = oldDoc.rawLines.slice(hunk.startLine1, hunk.endLine1);
  const newSlice = newDoc.rawLines.slice(hunk.startLine2, hunk.endLine2);

  // Target base document that `git apply` will match against, plus the lines we want to replace.
  let baseDoc: SplitDocumentResult;
  let baseStart: number;
  let baseEnd: number;
  let minusLines: readonly string[];
  let plusLines: readonly string[];
  let minusHasTrailingNewline: boolean;
  let plusHasTrailingNewline: boolean;
  let isReverse: boolean;

  if (mode === "stage") {
    baseDoc = indexDoc;
    baseStart = stagingInfo?.indexStart ?? hunk.startLine1;
    baseEnd = stagingInfo?.indexEnd ?? hunk.endLine1;
    minusLines = indexDoc.rawLines.slice(baseStart, baseEnd);
    plusLines = newSlice;
    minusHasTrailingNewline = indexDoc.hasTrailingNewline;
    plusHasTrailingNewline =
      baseEnd === indexDoc.lines.length && hunk.endLine2 === newDoc.lines.length
        ? newDoc.hasTrailingNewline
        : indexDoc.hasTrailingNewline;
    isReverse = false;
  } else if (mode === "unstage") {
    baseDoc = indexDoc;
    baseStart = stagingInfo?.indexStart ?? hunk.startLine2;
    baseEnd = stagingInfo?.indexEnd ?? hunk.endLine2;
    minusLines = oldSlice;
    plusLines = indexDoc.rawLines.slice(baseStart, baseEnd);
    minusHasTrailingNewline =
      baseEnd === indexDoc.lines.length && hunk.endLine1 === oldDoc.lines.length
        ? oldDoc.hasTrailingNewline
        : indexDoc.hasTrailingNewline;
    plusHasTrailingNewline = indexDoc.hasTrailingNewline;
    isReverse = true;
  } else {
    // mode === "revert": reverse-applied onto working tree (`newDoc`).
    baseDoc = newDoc;
    baseStart = hunk.startLine2;
    baseEnd = hunk.endLine2;
    minusLines = oldSlice;
    plusLines = newSlice;
    minusHasTrailingNewline =
      baseEnd === newDoc.lines.length && hunk.endLine1 === oldDoc.lines.length
        ? oldDoc.hasTrailingNewline
        : newDoc.hasTrailingNewline;
    plusHasTrailingNewline = newDoc.hasTrailingNewline;
    isReverse = true;
  }

  // Nothing to change if old/new slices and trailing newline already match.
  const touchesBaseEof = baseEnd === baseDoc.lines.length;
  if (
    slicesEqual(minusLines, plusLines) &&
    (!touchesBaseEof || minusHasTrailingNewline === plusHasTrailingNewline)
  ) {
    return null;
  }

  const ctxBeforeCount = Math.min(contextLines, baseStart);
  const ctxAfterCount = Math.min(contextLines, Math.max(0, baseDoc.lines.length - baseEnd));
  const ctxBefore = baseDoc.rawLines.slice(baseStart - ctxBeforeCount, baseStart);
  const ctxAfter = baseDoc.rawLines.slice(baseEnd, baseEnd + ctxAfterCount);

  const oldCount = ctxBefore.length + minusLines.length + ctxAfter.length;
  const newCount = ctxBefore.length + plusLines.length + ctxAfter.length;

  // Compute 1-based hunk header starts (`0` when count is 0 and anchored at top of file).
  const baseAnchor0 = baseStart - ctxBefore.length;
  const computeStart = (count: number): number => {
    if (count === 0) return baseAnchor0;
    return baseAnchor0 + 1;
  };

  let oldStart: number;
  let newStart: number;
  if (isReverse) {
    // `git apply --reverse` uses `newStart` (the `+` side) to locate the hunk in `baseDoc`.
    newStart = computeStart(newCount);
    oldStart = oldCount === 0 ? baseAnchor0 : baseAnchor0 + 1;
  } else {
    // Forward `git apply` uses `oldStart` (the `-` side) to locate the hunk in `baseDoc`.
    oldStart = computeStart(oldCount);
    newStart = newCount === 0 ? baseAnchor0 : baseAnchor0 + 1;
  }

  const bodyLines: string[] = [];
  for (const line of ctxBefore) {
    bodyLines.push(` ${line}`);
  }
  for (const line of minusLines) {
    bodyLines.push(`-${line}`);
  }
  if (
    ctxAfter.length === 0 &&
    touchesBaseEof &&
    minusLines.length > 0 &&
    !minusHasTrailingNewline
  ) {
    bodyLines.push("\\ No newline at end of file");
  }
  for (const line of plusLines) {
    bodyLines.push(`+${line}`);
  }
  if (ctxAfter.length === 0 && touchesBaseEof && plusLines.length > 0 && !plusHasTrailingNewline) {
    bodyLines.push("\\ No newline at end of file");
  }
  for (let i = 0; i < ctxAfter.length; i++) {
    bodyLines.push(` ${ctxAfter[i]!}`);
    if (
      i === ctxAfter.length - 1 &&
      baseEnd + ctxAfter.length === baseDoc.lines.length &&
      !baseDoc.hasTrailingNewline
    ) {
      bodyLines.push("\\ No newline at end of file");
    }
  }

  const aPath = formatGitHeaderPath("a/", path);
  const bPath = formatGitHeaderPath("b/", path);
  const header = [
    `diff --git ${aPath} ${bPath}`,
    `--- ${aPath}`,
    `+++ ${bPath}`,
    `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
  ];

  return `${[...header, ...bodyLines].join("\n")}\n`;
}

/* ── Unchanged Fold Expansion (Global Toggle + Stepwise +20 Lines) ─────────── */

export const FOLD_EXPAND_STEP = 20;

export interface FoldExpansionState {
  /** Number of lines revealed downward from the top of the fold (below upper hunk). */
  readonly top: number;
  /** Number of lines revealed upward from the bottom of the fold (above lower hunk). */
  readonly bottom: number;
  /** True once the entire fold has been expanded. */
  readonly all?: boolean;
}

export type FoldExpandDirection = "all" | "up" | "down";

export interface EffectiveFoldSlice {
  readonly fold: UnchangedFoldRegion;
  readonly id: string;
  readonly startLine1: number;
  readonly endLine1: number;
  readonly startLine2: number;
  readonly endLine2: number;
  readonly remainingLines: number;
  /** Can reveal 20 lines upward from the bottom edge of the fold (above next hunk). */
  readonly canExpandUp: boolean;
  /** Can reveal 20 lines downward from the top edge of the fold (below previous hunk). */
  readonly canExpandDown: boolean;
}

export function resolveActiveFolds(
  folds: readonly UnchangedFoldRegion[],
  expansions: Readonly<Record<string, FoldExpansionState | undefined>>,
  expandAllUnchanged: boolean,
  totalLines1: number,
): readonly EffectiveFoldSlice[] {
  if (expandAllUnchanged || folds.length === 0) return [];
  const active: EffectiveFoldSlice[] = [];
  for (const fold of folds) {
    const exp = expansions[fold.id];
    if (exp?.all) continue;
    const top = Math.max(0, exp?.top ?? 0);
    const bottom = Math.max(0, exp?.bottom ?? 0);
    const remaining = fold.lineCount - top - bottom;
    if (remaining <= 0) continue;

    const startLine1 = fold.startLine1 + top;
    const endLine1 = fold.endLine1 - bottom;
    const startLine2 = fold.startLine2 + top;
    const endLine2 = fold.endLine2 - bottom;
    const allowSteps = remaining > FOLD_EXPAND_STEP;
    const touchesStart = fold.startLine1 === 0;
    const touchesEnd = fold.endLine1 >= totalLines1;

    active.push({
      fold,
      id: fold.id,
      startLine1,
      endLine1,
      startLine2,
      endLine2,
      remainingLines: remaining,
      canExpandUp: allowSteps && !touchesEnd,
      canExpandDown: allowSteps && !touchesStart,
    });
  }
  return active;
}

export function stepExpandFold(
  prev: Readonly<Record<string, FoldExpansionState | undefined>>,
  fold: UnchangedFoldRegion,
  direction: FoldExpandDirection,
  step = FOLD_EXPAND_STEP,
): Record<string, FoldExpansionState | undefined> {
  const curr = prev[fold.id] ?? { top: 0, bottom: 0 };
  if (direction === "all") {
    return { ...prev, [fold.id]: { top: 0, bottom: 0, all: true } };
  }
  const nextTop = direction === "down" ? curr.top + step : curr.top;
  const nextBottom = direction === "up" ? curr.bottom + step : curr.bottom;
  if (nextTop + nextBottom >= fold.lineCount) {
    return { ...prev, [fold.id]: { top: 0, bottom: 0, all: true } };
  }
  return {
    ...prev,
    [fold.id]: { top: nextTop, bottom: nextBottom },
  };
}
