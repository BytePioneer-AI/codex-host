import assert from "node:assert/strict";
import {
  annotateHunkWordDiffs,
  buildSplitRows,
  computeContextGaps,
  computeWordDiff,
  expandContextRange,
  MAX_WORD_DIFF_LINE_LENGTH,
  parseUnifiedPatch,
  splitContentLines,
} from "../src/client/git/git-diff-parser.ts";

type TestSuiteFn = (name: string, fn: () => void) => unknown;
const { describe, it }: { describe: TestSuiteFn; it: TestSuiteFn } = process.env.VITEST
  ? await import("vitest")
  : await import("node:test");

describe("parseUnifiedPatch", () => {
  it("parses multi-hunk diffs with line numbers, headings, and no-newline markers", () => {
    const patch = [
      "diff --git a/src/math.ts b/src/math.ts",
      "index 1111111..2222222 100644",
      "--- a/src/math.ts",
      "+++ b/src/math.ts",
      "@@ -2,4 +2,5 @@ export function add(a: number, b: number) {",
      " const base = 1;",
      "-return a + b;",
      "+const total = a + b;",
      "+return total;",
      " }",
      "@@ -20,3 +21,2 @@ export function mul(a: number, b: number) {",
      " const factor = 2;",
      "-return a * b * factor;",
      "-}",
      "+return a * b;",
      "\\ No newline at end of file",
      "",
    ].join("\n");

    const hunks = parseUnifiedPatch(patch);
    assert.equal(hunks.length, 2);

    const h0 = hunks[0]!;
    assert.equal(h0.oldStart, 2);
    assert.equal(h0.oldLines, 4);
    assert.equal(h0.newStart, 2);
    assert.equal(h0.newLines, 5);
    assert.equal(h0.sectionHeading, "export function add(a: number, b: number) {");
    assert.deepEqual(
      h0.lines.map((l) => [l.kind, l.oldLine, l.newLine, l.text]),
      [
        ["context", 2, 2, "const base = 1;"],
        ["del", 3, null, "return a + b;"],
        ["add", null, 3, "const total = a + b;"],
        ["add", null, 4, "return total;"],
        ["context", 4, 5, "}"],
      ],
    );

    const h1 = hunks[1]!;
    assert.equal(h1.oldStart, 20);
    assert.equal(h1.newStart, 21);
    assert.equal(h1.lines.length, 4);
    assert.equal(h1.lines[3]!.noNewline, true);
    assert.equal(h1.lines[3]!.newLine, 22);
  });

  it("parses purely added and purely deleted files", () => {
    const addedPatch = [
      "diff --git a/new.ts b/new.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/new.ts",
      "@@ -0,0 +1,3 @@",
      "+export const a = 1;",
      "+export const b = 2;",
      "+export const c = 3;",
    ].join("\n");

    const addedHunks = parseUnifiedPatch(addedPatch);
    assert.equal(addedHunks.length, 1);
    assert.equal(addedHunks[0]!.oldStart, 0);
    assert.equal(addedHunks[0]!.oldLines, 0);
    assert.deepEqual(
      addedHunks[0]!.lines.map((l) => [l.kind, l.oldLine, l.newLine]),
      [
        ["add", null, 1],
        ["add", null, 2],
        ["add", null, 3],
      ],
    );

    const deletedPatch = [
      "diff --git a/old.ts b/old.ts",
      "deleted file mode 100644",
      "--- a/old.ts",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-const legacy = true;",
      "-export default legacy;",
    ].join("\n");

    const deletedHunks = parseUnifiedPatch(deletedPatch);
    assert.equal(deletedHunks.length, 1);
    assert.equal(deletedHunks[0]!.newLines, 0);
    assert.deepEqual(
      deletedHunks[0]!.lines.map((l) => [l.kind, l.oldLine, l.newLine]),
      [
        ["del", 1, null],
        ["del", 2, null],
      ],
    );
  });
});

describe("computeWordDiff", () => {
  it("highlights only changed word tokens on paired lines", () => {
    const oldLine = "const timeoutMs = 3000;";
    const newLine = "const timeoutMs = 5000;";
    const diff = computeWordDiff(oldLine, newLine);

    assert.equal(diff.skipped, false);
    assert.deepEqual(
      diff.oldRanges.map((r) => oldLine.slice(r.start, r.end)),
      ["3000"],
    );
    assert.deepEqual(
      diff.newRanges.map((r) => newLine.slice(r.start, r.end)),
      ["5000"],
    );
  });

  it("handles CJK text and multiple edits accurately", () => {
    const oldLine = "状态：等待提交，共 2 个文件";
    const newLine = "状态：已暂存，共 5 个文件";
    const diff = computeWordDiff(oldLine, newLine);

    assert.equal(diff.skipped, false);
    assert.deepEqual(
      diff.oldRanges.map((r) => oldLine.slice(r.start, r.end)),
      ["等待提交", "2"],
    );
    assert.deepEqual(
      diff.newRanges.map((r) => newLine.slice(r.start, r.end)),
      ["已暂存", "5"],
    );
  });

  it("skips word diffing for oversized lines above the safety threshold", () => {
    const longOld = "a".repeat(MAX_WORD_DIFF_LINE_LENGTH + 1);
    const longNew = `${"a".repeat(MAX_WORD_DIFF_LINE_LENGTH)}b`;
    const diff = computeWordDiff(longOld, longNew);

    assert.equal(diff.skipped, true);
    assert.deepEqual(diff.oldRanges, []);
    assert.deepEqual(diff.newRanges, []);
  });
});

describe("buildSplitRows & annotateHunkWordDiffs", () => {
  it("pairs contiguous deletions with additions and pads surplus rows with null", () => {
    const patch = [
      "@@ -1,4 +1,5 @@",
      " header();",
      "-const count = 1;",
      "-const label = 'old';",
      "+const count = 2;",
      "+const label = 'new';",
      "+const extra = true;",
      " footer();",
    ].join("\n");

    const hunk = parseUnifiedPatch(patch)[0]!;
    const rows = buildSplitRows(hunk);
    assert.equal(rows.length, 5);

    // Context row
    assert.equal(rows[0]!.left?.kind, "context");
    assert.equal(rows[0]!.right?.kind, "context");

    // Paired change row 1: count 1 -> 2
    assert.equal(rows[1]!.left?.kind, "del");
    assert.equal(rows[1]!.right?.kind, "add");
    assert.deepEqual(
      rows[1]!.left!.wordRanges.map((r) => rows[1]!.left!.text.slice(r.start, r.end)),
      ["1"],
    );
    assert.deepEqual(
      rows[1]!.right!.wordRanges.map((r) => rows[1]!.right!.text.slice(r.start, r.end)),
      ["2"],
    );

    // Paired change row 2: 'old' -> 'new'
    assert.deepEqual(
      rows[2]!.left!.wordRanges.map((r) => rows[2]!.left!.text.slice(r.start, r.end)),
      ["old"],
    );
    assert.deepEqual(
      rows[2]!.right!.wordRanges.map((r) => rows[2]!.right!.text.slice(r.start, r.end)),
      ["new"],
    );

    // Surplus addition row padded with null left cell
    assert.equal(rows[3]!.left, null);
    assert.equal(rows[3]!.right?.kind, "add");
    assert.equal(rows[3]!.right?.text, "const extra = true;");

    // Unified annotation also attaches word ranges to paired lines
    const annotated = annotateHunkWordDiffs(hunk);
    assert.equal(annotated[1]!.wordRanges.length, 1);
    assert.equal(annotated[3]!.wordRanges.length, 1);
    assert.equal(annotated[5]!.wordRanges.length, 0);
  });
});

describe("computeContextGaps & expandContextRange", () => {
  it("computes start, middle, and end gaps and expands incrementally in all directions", () => {
    const fileLines = Array.from({ length: 60 }, (_, idx) => `line ${idx + 1}`);
    const content = `${fileLines.join("\n")}\n`;
    assert.equal(splitContentLines(content).length, 60);

    const patch = [
      "@@ -10,3 +10,3 @@",
      " line 10",
      "-line 11",
      "+line 11 edited",
      " line 12",
      "@@ -40,3 +40,3 @@",
      " line 40",
      "-line 41",
      "+line 41 edited",
      " line 42",
    ].join("\n");

    const hunks = parseUnifiedPatch(patch);
    const gaps = computeContextGaps(hunks, 60, 60);

    const beforeFirst = gaps.beforeFirst;
    assert.ok(beforeFirst !== null);
    assert.equal(beforeFirst.oldStart, 1);
    assert.equal(beforeFirst.oldEnd, 9);
    assert.equal(beforeFirst.lineCount, 9);

    assert.equal(gaps.between.length, 1);
    const middle = gaps.between[0]!;
    assert.equal(middle.oldStart, 13);
    assert.equal(middle.oldEnd, 39);
    assert.equal(middle.lineCount, 27);

    const afterLast = gaps.afterLast;
    assert.ok(afterLast !== null);
    assert.equal(afterLast.oldStart, 43);
    assert.equal(afterLast.oldEnd, 60);
    assert.equal(afterLast.lineCount, 18);

    // Expand 20 lines down from middle gap (13..32), leaving 7 lines (33..39).
    const stepDown = expandContextRange({
      oldLines: fileLines,
      newLines: fileLines,
      oldStart: middle.oldStart,
      oldEnd: middle.oldEnd,
      newStart: middle.newStart,
      newEnd: middle.newEnd,
      count: 20,
      direction: "down",
    });
    assert.equal(stepDown.lines.length, 20);
    assert.equal(stepDown.lines[0]!.oldLine, 13);
    assert.equal(stepDown.lines[19]!.oldLine, 32);
    assert.equal(stepDown.remaining?.oldStart, 33);
    assert.equal(stepDown.remaining?.oldEnd, 39);
    assert.equal(stepDown.remaining?.lineCount, 7);

    // Expand upward 5 lines from top gap (lines 5..9), leaving 1..4.
    const stepUp = expandContextRange({
      oldLines: fileLines,
      newLines: fileLines,
      oldStart: beforeFirst.oldStart,
      oldEnd: beforeFirst.oldEnd,
      newStart: beforeFirst.newStart,
      newEnd: beforeFirst.newEnd,
      count: 5,
      direction: "up",
    });
    assert.deepEqual(
      stepUp.lines.map((l) => l.oldLine),
      [5, 6, 7, 8, 9],
    );
    assert.equal(stepUp.remaining?.oldStart, 1);
    assert.equal(stepUp.remaining?.oldEnd, 4);

    // Expand all remaining lines from out-of-bounds clamped range safely.
    const clamped = expandContextRange({
      oldLines: fileLines,
      newLines: fileLines,
      oldStart: 58,
      oldEnd: 99,
      newStart: 58,
      newEnd: 99,
      direction: "all",
    });
    assert.deepEqual(
      clamped.lines.map((l) => l.newLine),
      [58, 59, 60],
    );
    assert.equal(clamped.remaining, null);
  });
});
