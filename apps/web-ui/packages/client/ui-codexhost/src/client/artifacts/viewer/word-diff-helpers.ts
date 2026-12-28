/** Pure word-level diff (CJK + Latin friendly) and section-level changed-heading helpers. */
import { diffArrays } from "diff";
import {
  extractMarkdownHeadings,
  type MarkdownHeading,
  type MarkdownHeadingDepth,
} from "@deepseek-ai/dsh-client-ui-sidebar-documentpreview/markdown-toc";
import { normalizeHeadingSlug } from "./viewer-reading-helpers.ts";

export type WordDiffSegmentKind = "equal" | "added" | "removed";

export interface WordDiffSegment {
  readonly kind: WordDiffSegmentKind;
  readonly text: string;
  /** 0-based logical change block index shared by contiguous removed/added segments. */
  readonly changeIndex?: number | undefined;
}

export type WordDiffBlockKind = "heading" | "code" | "blockquote" | "paragraph";

export interface WordDiffParagraph {
  readonly id: string;
  readonly status: "unchanged" | "modified" | "added" | "removed";
  readonly blockKind: WordDiffBlockKind;
  readonly headingDepth?: MarkdownHeadingDepth | undefined;
  readonly segments: readonly WordDiffSegment[];
  readonly firstChangeIndex?: number | undefined;
}

export interface WordDiffDocument {
  readonly paragraphs: readonly WordDiffParagraph[];
  readonly totalChanges: number;
}

/**
 * Tokenize text so CJK ideographs/kana/hangul diff at character granularity while
 * Latin/alphanumeric words stay whole and whitespace stays intact.
 */
const WORD_TOKEN_RE =
  /\r?\n|[ \t]+|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])[\p{L}\p{N}_])+|./gu;

const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/u;
const ATX_HEADING_RE = /^[ ]{0,3}(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/u;
const BLOCKQUOTE_LINE_RE = /^[ ]{0,3}>[ ]?/u;

export function tokenizeForWordDiff(text: string): string[] {
  if (text.length === 0) return [];
  const matches = text.match(WORD_TOKEN_RE);
  return matches ?? [];
}

/** Split Markdown into paragraph blocks while keeping fenced code blocks intact. */
function splitMarkdownBlocks(rawText: string): string[] {
  const normalized = rawText.replace(/\r\n?/gu, "\n");
  if (normalized.trim().length === 0) return [];

  const lines = normalized.split("\n");
  const blocks: string[] = [];
  let current: string[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  const flush = (): void => {
    if (current.length === 0) return;
    const joined = current.join("\n").replace(/^\n+|\n+$/gu, "");
    if (joined.length > 0) blocks.push(joined);
    current = [];
  };

  for (const line of lines) {
    if (fenceChar !== null) {
      current.push(line);
      const trimmed = line.replace(/^[ ]{0,3}/u, "");
      if (
        trimmed.startsWith(fenceChar.repeat(fenceLen)) &&
        new RegExp(`^${fenceChar}{${fenceLen},}[ \\t]*$`, "u").test(trimmed)
      ) {
        fenceChar = null;
        fenceLen = 0;
        flush();
      }
      continue;
    }

    if (line.trim().length === 0) {
      flush();
      continue;
    }

    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch !== null) {
      const marker = fenceMatch[1] ?? "";
      const info = fenceMatch[2] ?? "";
      if (marker[0] === "~" || !info.includes("`")) {
        flush();
        fenceChar = marker[0] as "`" | "~";
        fenceLen = marker.length;
        current.push(line);
        continue;
      }
    }

    // Isolate single-line ATX headings as their own blocks so heading edits align cleanly.
    if (ATX_HEADING_RE.test(line)) {
      flush();
      blocks.push(line);
      continue;
    }

    current.push(line);
  }

  flush();
  return blocks;
}

interface ParsedBlockMeta {
  readonly blockKind: WordDiffBlockKind;
  readonly headingDepth?: MarkdownHeadingDepth | undefined;
  readonly displayText: string;
}

function classifyBlock(block: string): ParsedBlockMeta {
  const lines = block.split("\n");
  if (lines.length === 1) {
    const headingMatch = ATX_HEADING_RE.exec(lines[0] ?? "");
    if (headingMatch !== null) {
      return {
        blockKind: "heading",
        headingDepth: headingMatch[1]!.length as MarkdownHeadingDepth,
        displayText: headingMatch[2]!.trim(),
      };
    }
  }
  if (FENCE_OPEN_RE.test(lines[0] ?? "")) {
    return { blockKind: "code", displayText: block };
  }
  if (lines.every((line) => BLOCKQUOTE_LINE_RE.test(line))) {
    return {
      blockKind: "blockquote",
      displayText: lines.map((line) => line.replace(BLOCKQUOTE_LINE_RE, "")).join("\n"),
    };
  }
  return { blockKind: "paragraph", displayText: block };
}

function tokenSimilarity(oldBlock: string, newBlock: string): number {
  const oldTokens = tokenizeForWordDiff(oldBlock).filter((t) => t.trim().length > 0);
  const newTokens = tokenizeForWordDiff(newBlock).filter((t) => t.trim().length > 0);
  if (oldTokens.length === 0 || newTokens.length === 0) return 0;

  const counts = new Map<string, number>();
  for (const token of oldTokens) {
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  let shared = 0;
  for (const token of newTokens) {
    const remaining = counts.get(token) ?? 0;
    if (remaining > 0) {
      shared += 1;
      counts.set(token, remaining - 1);
    }
  }
  return (2 * shared) / (oldTokens.length + newTokens.length);
}

type AlignedBlockOp =
  | { readonly kind: "modified"; readonly oldBlock: string; readonly newBlock: string }
  | { readonly kind: "removed"; readonly oldBlock: string }
  | { readonly kind: "added"; readonly newBlock: string };

const MIN_PAIR_SIMILARITY = 0.25;
const MAX_DP_CELLS = 400;

function alignChangedBlocks(
  removedBlocks: readonly string[],
  addedBlocks: readonly string[],
): AlignedBlockOp[] {
  const rLen = removedBlocks.length;
  const aLen = addedBlocks.length;

  if (rLen === 1 && aLen === 1) {
    return [{ kind: "modified", oldBlock: removedBlocks[0]!, newBlock: addedBlocks[0]! }];
  }

  if (rLen * aLen > MAX_DP_CELLS) {
    const ops: AlignedBlockOp[] = [];
    const paired = Math.min(rLen, aLen);
    for (let i = 0; i < paired; i += 1) {
      ops.push({ kind: "modified", oldBlock: removedBlocks[i]!, newBlock: addedBlocks[i]! });
    }
    for (let i = paired; i < rLen; i += 1)
      ops.push({ kind: "removed", oldBlock: removedBlocks[i]! });
    for (let i = paired; i < aLen; i += 1) ops.push({ kind: "added", newBlock: addedBlocks[i]! });
    return ops;
  }

  // DP similarity alignment so inserting a paragraph before a modified paragraph stays aligned.
  const scores: number[][] = Array.from({ length: rLen }, (_, i) =>
    Array.from({ length: aLen }, (_, j) => tokenSimilarity(removedBlocks[i]!, addedBlocks[j]!)),
  );
  const dp: number[][] = Array.from({ length: rLen + 1 }, () =>
    new Array<number>(aLen + 1).fill(0),
  );
  const choice: Uint8Array[] = Array.from({ length: rLen + 1 }, () => new Uint8Array(aLen + 1));

  for (let i = rLen - 1; i >= 0; i -= 1) {
    for (let j = aLen - 1; j >= 0; j -= 1) {
      const skipOld = dp[i + 1]![j]!;
      const skipNew = dp[i]![j + 1]!;
      let best = skipOld;
      let move = 1; // 1 = remove old
      if (skipNew > best) {
        best = skipNew;
        move = 2; // 2 = add new
      }
      const sim = scores[i]![j]!;
      if (sim >= MIN_PAIR_SIMILARITY) {
        const pairScore = sim + dp[i + 1]![j + 1]!;
        if (pairScore >= best) {
          best = pairScore;
          move = 3; // 3 = pair
        }
      }
      dp[i]![j] = best;
      choice[i]![j] = move;
    }
  }

  const ops: AlignedBlockOp[] = [];
  let i = 0;
  let j = 0;
  while (i < rLen || j < aLen) {
    if (i < rLen && j < aLen) {
      const move = choice[i]![j]!;
      if (move === 3) {
        ops.push({ kind: "modified", oldBlock: removedBlocks[i]!, newBlock: addedBlocks[j]! });
        i += 1;
        j += 1;
      } else if (move === 1) {
        ops.push({ kind: "removed", oldBlock: removedBlocks[i]! });
        i += 1;
      } else {
        ops.push({ kind: "added", newBlock: addedBlocks[j]! });
        j += 1;
      }
    } else if (i < rLen) {
      ops.push({ kind: "removed", oldBlock: removedBlocks[i]! });
      i += 1;
    } else {
      ops.push({ kind: "added", newBlock: addedBlocks[j]! });
      j += 1;
    }
  }
  return ops;
}

function buildModifiedSegments(
  oldText: string,
  newText: string,
  nextChangeIndex: () => number,
): {
  readonly segments: readonly WordDiffSegment[];
  readonly firstChangeIndex?: number | undefined;
} {
  const parts = diffArrays(tokenizeForWordDiff(oldText), tokenizeForWordDiff(newText));
  const segments: WordDiffSegment[] = [];
  let activeChange: number | undefined;
  let firstChangeIndex: number | undefined;

  for (const part of parts) {
    const joined = part.value.join("");
    if (joined.length === 0) continue;

    if (part.added || part.removed) {
      if (activeChange === undefined) {
        activeChange = nextChangeIndex();
        if (firstChangeIndex === undefined) firstChangeIndex = activeChange;
      }
      const kind: WordDiffSegmentKind = part.added ? "added" : "removed";
      const prev = segments[segments.length - 1];
      if (prev !== undefined && prev.kind === kind && prev.changeIndex === activeChange) {
        segments[segments.length - 1] = {
          kind,
          text: prev.text + joined,
          changeIndex: activeChange,
        };
      } else {
        segments.push({ kind, text: joined, changeIndex: activeChange });
      }
    } else {
      // Non-whitespace equal text breaks a contiguous change block.
      if (joined.trim().length > 0) {
        activeChange = undefined;
      }
      const prev = segments[segments.length - 1];
      if (prev !== undefined && prev.kind === "equal") {
        segments[segments.length - 1] = { kind: "equal", text: prev.text + joined };
      } else {
        segments.push({ kind: "equal", text: joined });
      }
    }
  }

  return { segments, firstChangeIndex };
}

/**
 * Build paragraph-structured word-level diffs with sequential logical change indices
 * (`0..totalChanges-1`) suitable for editorial review and next/prev change stepping.
 */
export function buildWordDiffParagraphs(oldText: string, newText: string): WordDiffDocument {
  const oldBlocks = splitMarkdownBlocks(oldText);
  const newBlocks = splitMarkdownBlocks(newText);

  if (oldBlocks.length === 0 && newBlocks.length === 0) {
    return { paragraphs: [], totalChanges: 0 };
  }

  const blockDiff = diffArrays(oldBlocks, newBlocks);
  const paragraphs: WordDiffParagraph[] = [];
  let changeCounter = 0;
  const allocateChangeIndex = (): number => {
    const idx = changeCounter;
    changeCounter += 1;
    return idx;
  };

  let idx = 0;
  while (idx < blockDiff.length) {
    const part = blockDiff[idx]!;
    if (!part.added && !part.removed) {
      for (const block of part.value) {
        const meta = classifyBlock(block);
        paragraphs.push({
          id: `p-${paragraphs.length}`,
          status: "unchanged",
          blockKind: meta.blockKind,
          ...(meta.headingDepth !== undefined ? { headingDepth: meta.headingDepth } : {}),
          segments: [{ kind: "equal", text: meta.displayText }],
        });
      }
      idx += 1;
      continue;
    }

    const removedBlocks: string[] = [];
    const addedBlocks: string[] = [];
    while (idx < blockDiff.length && (blockDiff[idx]!.removed || blockDiff[idx]!.added)) {
      const current = blockDiff[idx]!;
      if (current.removed) removedBlocks.push(...current.value);
      else if (current.added) addedBlocks.push(...current.value);
      idx += 1;
    }

    const aligned = alignChangedBlocks(removedBlocks, addedBlocks);
    for (const op of aligned) {
      if (op.kind === "modified") {
        const oldMeta = classifyBlock(op.oldBlock);
        const newMeta = classifyBlock(op.newBlock);
        const sameKind = oldMeta.blockKind === newMeta.blockKind;
        const leftText = sameKind ? oldMeta.displayText : op.oldBlock;
        const rightText = sameKind ? newMeta.displayText : op.newBlock;
        const { segments, firstChangeIndex } = buildModifiedSegments(
          leftText,
          rightText,
          allocateChangeIndex,
        );
        paragraphs.push({
          id: `p-${paragraphs.length}`,
          status: firstChangeIndex !== undefined ? "modified" : "unchanged",
          blockKind: sameKind ? newMeta.blockKind : "paragraph",
          ...(sameKind && newMeta.headingDepth !== undefined
            ? { headingDepth: newMeta.headingDepth }
            : {}),
          segments,
          ...(firstChangeIndex !== undefined ? { firstChangeIndex } : {}),
        });
      } else if (op.kind === "removed") {
        const meta = classifyBlock(op.oldBlock);
        const changeIndex = allocateChangeIndex();
        paragraphs.push({
          id: `p-${paragraphs.length}`,
          status: "removed",
          blockKind: meta.blockKind,
          ...(meta.headingDepth !== undefined ? { headingDepth: meta.headingDepth } : {}),
          segments: [{ kind: "removed", text: meta.displayText, changeIndex }],
          firstChangeIndex: changeIndex,
        });
      } else {
        const meta = classifyBlock(op.newBlock);
        const changeIndex = allocateChangeIndex();
        paragraphs.push({
          id: `p-${paragraphs.length}`,
          status: "added",
          blockKind: meta.blockKind,
          ...(meta.headingDepth !== undefined ? { headingDepth: meta.headingDepth } : {}),
          segments: [{ kind: "added", text: meta.displayText, changeIndex }],
          firstChangeIndex: changeIndex,
        });
      }
    }
  }

  return { paragraphs, totalChanges: changeCounter };
}

function buildSectionMap(
  markdown: string,
  extractedHeadings?: readonly MarkdownHeading[],
): Map<string, string> {
  const headings = extractedHeadings ?? extractMarkdownHeadings(markdown);
  const map = new Map<string, string>();
  if (headings.length === 0) return map;

  const lines = markdown.replace(/\r\n?/gu, "\n").split("\n");
  for (let i = 0; i < headings.length; i += 1) {
    const heading = headings[i]!;
    const startLine = Math.max(0, heading.line - 1);
    let endLine = lines.length;
    for (let j = i + 1; j < headings.length; j += 1) {
      if (headings[j]!.depth <= heading.depth) {
        endLine = Math.max(startLine, headings[j]!.line - 1);
        break;
      }
    }
    const sectionText = lines.slice(startLine, endLine).join("\n").trim();
    map.set(normalizeHeadingSlug(heading.id), sectionText);
  }
  return map;
}

/**
 * Compare sections between `oldText` and `newText` (each spanning from its heading line
 * up to the next heading of the same or higher level) and return normalized heading slugs
 * whose sections were added or modified.
 */
export function collectChangedHeadingIds(
  oldText: string,
  newText: string,
  headings: readonly MarkdownHeading[],
): ReadonlySet<string> {
  if (headings.length === 0 || oldText === newText) return new Set<string>();

  const oldSections = buildSectionMap(oldText);
  const newExtracted = extractMarkdownHeadings(newText);
  const newSections =
    newExtracted.length > 0
      ? buildSectionMap(newText, newExtracted)
      : buildSectionMap(newText, headings);

  const changed = new Set<string>();
  for (const heading of headings) {
    const slug = normalizeHeadingSlug(heading.id);
    const nextSection = newSections.get(slug);
    const prevSection = oldSections.get(slug);
    if (prevSection === undefined || nextSection === undefined || prevSection !== nextSection) {
      changed.add(slug);
    }
  }
  return changed;
}
