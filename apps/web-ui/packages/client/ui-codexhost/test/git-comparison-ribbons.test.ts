import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  bandAt,
  bandPath,
  buildComparisonModel,
  buildHunkPatch,
  computeFollowScrollTop,
  computeHunkStagingStates,
  FOLD_EXPAND_STEP,
  resolveActiveFolds,
  stepExpandFold,
  transferY,
  type FoldExpansionState,
  type UnchangedFoldRegion,
} from "../src/client/git/diff-ribbons.ts";
import {
  buildRepoUnifiedChanges,
  computeDiffStatBlocks,
  flattenAllChangeTargets,
  formatCompactDirHint,
  lookupFileStagingState,
} from "../src/client/git/git-tree-model.ts";
import { resolveSyncBannerKind } from "../src/client/git/GitSyncBanner.tsx";
import { normalizeDisplayRefs } from "../src/client/git/GitCommitGraph.tsx";
import {
  analyzeCommitMessage,
  formatCommitMessage,
  insertBlankLineAfterSubject,
} from "../src/client/git/GitCommitBox.tsx";
import { findWorktreeForBranch, isValidNewBranchName } from "../src/client/git/GitBranchMenu.tsx";
import {
  CENTER_OVERLAY_MIN_WIDTH,
  computeOverlayStateAfterCommentSent,
  computeOverlayStateAfterFileClick,
  computeOverlayStateAfterTabClose,
  resolveDiffPresentationMode,
  shouldCloseOverlayOnEscape,
  shouldShowCenterOverlay,
  WIDE_LAYOUT_BREAKPOINT,
} from "../src/client/git/git-workbench-layout.ts";
import type {
  GitRepoDescriptor,
  WebGitStatusResult,
} from "../src/client/git/git-workbench-types.ts";

const tempDirs: string[] = [];

function makeTempGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "codexhost-hunk-patch-"));
  tempDirs.push(dir);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("OpenIdea comparison engine & diff-ribbons", () => {
  it("handles all 4 whitespace ignore modes accurately", () => {
    const oldText = "  const alpha = 1;\n\nconst beta = a + b;\n";
    const newText = "const alpha = 1;  \nconst beta = a+b;\n";

    const none = buildComparisonModel(oldText, newText, { whitespace: "none" });
    expect(none.hunks.length).toBeGreaterThan(0);

    const trim = buildComparisonModel(oldText, newText, { whitespace: "trim" });
    // Line 1 only differs in leading/trailing spaces, so trim ignores line 1; blank line + inner spaces still differ.
    expect(trim.hunks.every((h) => h.startLine1 > 0)).toBe(true);

    const all = buildComparisonModel(oldText, newText, { whitespace: "all" });
    expect(all.hunks.length).toBe(0);
  });

  it("computes fine-grained word-level inline ranges inside modified lines", () => {
    const oldText = "const timeoutMs = 1000;\nreturn fetchData(url);\n";
    const newText = "const timeoutMs = 2500;\nreturn fetchData(endpoint);\n";

    const model = buildComparisonModel(oldText, newText, {
      whitespace: "none",
      granularity: "words",
    });
    expect(model.hunks.length).toBe(1);
    const oldLine1Ranges = model.oldWordRanges.get(1) ?? [];
    const newLine1Ranges = model.newWordRanges.get(1) ?? [];
    expect(oldLine1Ranges.length).toBeGreaterThan(0);
    expect(newLine1Ranges.length).toBeGreaterThan(0);
    const oldChanged = oldLine1Ranges.map((r) => model.oldLines[0]!.slice(r.start, r.end));
    const newChanged = newLine1Ranges.map((r) => model.newLines[0]!.slice(r.start, r.end));
    expect(oldChanged.join("")).toContain("1000");
    expect(newChanged.join("")).toContain("2500");
  });

  it("detects relocated code blocks across a file", () => {
    const movedFn = [
      "export function calculateShippingCost(weightKg: number, zone: string): number {",
      "  const baseRate = zone === 'express' ? 24 : 12;",
      "  return baseRate + Math.ceil(weightKg) * 3;",
      "}",
    ];
    const middle = Array.from({ length: 12 }, (_, i) => `const fillerLine${i} = ${i};`);
    const oldText = [...movedFn, "", ...middle, ""].join("\n");
    const newText = [...middle, "", ...movedFn, ""].join("\n");

    const model = buildComparisonModel(oldText, newText);
    expect(model.movedBlocks.length).toBeGreaterThanOrEqual(1);
    expect(model.hunks.some((h) => h.movedOutId !== undefined || h.movedInId !== undefined)).toBe(
      true,
    );
  });

  it("produces valid SVG Bezier ribbon paths and unaligned 1/3-anchor scroll sync", () => {
    const path = bandPath(30, 10, 50, 20, 100);
    expect(path).toBe("M0 10C9 10 21 20 30 20L30 100C21 100 9 50 0 50Z");

    // Pure insertion sliver expands 0-height side to 2px.
    const sliver = bandPath(30, 40, 40, 40, 80);
    expect(sliver).toContain("M0 39");
    expect(sliver).toContain("0 41Z");

    const extents = [{ a0: 100, a1: 120, b0: 100, b1: 220 }];
    const bandInside = bandAt(extents, 500, 600, 150, "b");
    expect(bandInside.changed).toBe(true);
    // Inside a changed band, shorter side A waits at a1 = 120 when B reaches 150.
    expect(transferY([bandInside], 150, "b")).toBe(120);

    const follow = computeFollowScrollTop({
      masterScrollTop: 200,
      masterClientHeight: 300,
      slaveScrollHeight: 600,
      slaveClientHeight: 300,
      extents,
      endA: 500,
      endB: 600,
      from: "a",
    });
    expect(follow).toBe(300);
  });

  it("derives tri-state hunk staging and generates real git-applyable patches for stage, unstage, and revert", () => {
    const dir = makeTempGitRepo();
    const headContent = [
      "line 1",
      "line 2",
      "line 3",
      "line 4",
      "line 5",
      "line 6",
      "line 7",
      "line 8",
      "line 9",
      "line 10",
      "line 11",
      "line 12",
      "",
    ].join("\n");
    writeFileSync(join(dir, "demo.ts"), headContent, "utf8");
    execFileSync("git", ["add", "demo.ts"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

    // Modify two separate hunks (top and bottom, with different line count deltas!).
    const worktreeContent = [
      "line 1",
      "line 2 UPDATED",
      "line 2 EXTRA A",
      "line 2 EXTRA B",
      "line 3",
      "line 4",
      "line 5",
      "line 6",
      "line 7",
      "line 8",
      "line 9",
      "line 10",
      "line 11 CHANGED",
      "line 12",
      "",
    ].join("\n");
    writeFileSync(join(dir, "demo.ts"), worktreeContent, "utf8");

    const model = buildComparisonModel(headContent, worktreeContent);
    expect(model.hunks.length).toBe(2);

    // Initially nothing is staged.
    const initialStates = computeHunkStagingStates(
      headContent,
      headContent,
      worktreeContent,
      model.hunks,
      false,
    );
    expect(initialStates.map((s) => s.state)).toEqual(["unchecked", "unchecked"]);

    // 1. Stage hunk 0 only.
    const stagePatch0 = buildHunkPatch({
      path: "demo.ts",
      mode: "stage",
      oldRaw: headContent,
      indexRaw: headContent,
      newRaw: worktreeContent,
      hunk: model.hunks[0]!,
      stagingInfo: initialStates[0],
    });
    expect(stagePatch0).toBeTruthy();
    execFileSync("git", ["apply", "--cached", "--unidiff-zero", "--recount"], {
      cwd: dir,
      input: stagePatch0!,
    });

    const indexAfterStage0 = execFileSync("git", ["show", ":demo.ts"], {
      cwd: dir,
      encoding: "utf8",
    });
    const statesAfterStage0 = computeHunkStagingStates(
      headContent,
      indexAfterStage0,
      worktreeContent,
      model.hunks,
      false,
    );
    expect(statesAfterStage0.map((s) => s.state)).toEqual(["checked", "unchecked"]);

    // 2. Stage hunk 1 while hunk 0 is already staged (shifted line numbers in index!).
    const stagePatch1 = buildHunkPatch({
      path: "demo.ts",
      mode: "stage",
      oldRaw: headContent,
      indexRaw: indexAfterStage0,
      newRaw: worktreeContent,
      hunk: model.hunks[1]!,
      stagingInfo: statesAfterStage0[1],
    });
    expect(stagePatch1).toBeTruthy();
    execFileSync("git", ["apply", "--cached", "--unidiff-zero", "--recount"], {
      cwd: dir,
      input: stagePatch1!,
    });

    const indexAfterStageBoth = execFileSync("git", ["show", ":demo.ts"], {
      cwd: dir,
      encoding: "utf8",
    });
    expect(indexAfterStageBoth).toBe(worktreeContent);

    const statesBoth = computeHunkStagingStates(
      headContent,
      indexAfterStageBoth,
      worktreeContent,
      model.hunks,
      true,
    );
    expect(statesBoth.map((s) => s.state)).toEqual(["checked", "checked"]);

    // 3. Unstage hunk 0 only.
    const unstagePatch0 = buildHunkPatch({
      path: "demo.ts",
      mode: "unstage",
      oldRaw: headContent,
      indexRaw: indexAfterStageBoth,
      newRaw: worktreeContent,
      hunk: model.hunks[0]!,
      stagingInfo: statesBoth[0],
    });
    expect(unstagePatch0).toBeTruthy();
    execFileSync("git", ["apply", "--cached", "--reverse", "--unidiff-zero", "--recount"], {
      cwd: dir,
      input: unstagePatch0!,
    });

    const indexAfterUnstage0 = execFileSync("git", ["show", ":demo.ts"], {
      cwd: dir,
      encoding: "utf8",
    });
    const statesAfterUnstage0 = computeHunkStagingStates(
      headContent,
      indexAfterUnstage0,
      worktreeContent,
      model.hunks,
      false,
    );
    expect(statesAfterUnstage0.map((s) => s.state)).toEqual(["unchecked", "checked"]);

    // 4. Revert hunk 1 in the working tree.
    const revertPatch1 = buildHunkPatch({
      path: "demo.ts",
      mode: "revert",
      oldRaw: headContent,
      indexRaw: indexAfterUnstage0,
      newRaw: worktreeContent,
      hunk: model.hunks[1]!,
    });
    expect(revertPatch1).toBeTruthy();
    execFileSync("git", ["apply", "--reverse", "--unidiff-zero", "--recount"], {
      cwd: dir,
      input: revertPatch1!,
    });

    const wtAfterRevert = readFileSync(join(dir, "demo.ts"), "utf8");
    expect(wtAfterRevert).toContain("line 2 UPDATED");
    expect(wtAfterRevert).toContain("line 11\n");
    expect(wtAfterRevert).not.toContain("line 11 CHANGED");
  });

  it("handles EOF files without trailing newline in buildHunkPatch", () => {
    const dir = makeTempGitRepo();
    const headContent = "first\nsecond"; // no trailing newline
    writeFileSync(join(dir, "no-eof.txt"), headContent, "utf8");
    execFileSync("git", ["add", "no-eof.txt"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "no eof"], { cwd: dir });

    const wtContent = "first\nsecond modified"; // still no trailing newline
    writeFileSync(join(dir, "no-eof.txt"), wtContent, "utf8");

    const model = buildComparisonModel(headContent, wtContent);
    const states = computeHunkStagingStates(
      headContent,
      headContent,
      wtContent,
      model.hunks,
      false,
    );
    const patch = buildHunkPatch({
      path: "no-eof.txt",
      mode: "stage",
      oldRaw: headContent,
      indexRaw: headContent,
      newRaw: wtContent,
      hunk: model.hunks[0]!,
      stagingInfo: states[0],
    });
    expect(patch).toContain("\\ No newline at end of file");
    execFileSync("git", ["apply", "--cached", "--unidiff-zero", "--recount"], {
      cwd: dir,
      input: patch!,
    });
    expect(execFileSync("git", ["show", ":no-eof.txt"], { cwd: dir, encoding: "utf8" })).toBe(
      wtContent,
    );
  });

  it("preserves CR bytes in buildHunkPatch for CRLF files across stage, unstage, and revert", () => {
    const dir = makeTempGitRepo();
    execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: dir });
    const headContent = [
      "alpha",
      "beta",
      "gamma",
      "delta",
      "epsilon",
      "zeta",
      "eta",
      "theta",
      "iota",
      "",
    ].join("\r\n");
    writeFileSync(join(dir, "crlf.txt"), headContent, "utf8");
    execFileSync("git", ["add", "crlf.txt"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "init crlf"], { cwd: dir });

    const wtContent = [
      "alpha",
      "beta MODIFIED",
      "gamma",
      "delta",
      "epsilon",
      "zeta",
      "eta",
      "theta CHANGED",
      "iota",
      "",
    ].join("\r\n");
    writeFileSync(join(dir, "crlf.txt"), wtContent, "utf8");

    const model = buildComparisonModel(headContent, wtContent);
    expect(model.hunks.length).toBe(2);

    const states = computeHunkStagingStates(
      headContent,
      headContent,
      wtContent,
      model.hunks,
      false,
    );
    const stagePatch0 = buildHunkPatch({
      path: "crlf.txt",
      mode: "stage",
      oldRaw: headContent,
      indexRaw: headContent,
      newRaw: wtContent,
      hunk: model.hunks[0]!,
      stagingInfo: states[0],
    });
    expect(stagePatch0).toContain("+beta MODIFIED\r\n");
    expect(stagePatch0).toContain(" alpha\r\n");
    execFileSync("git", ["apply", "--cached", "--unidiff-zero", "--recount"], {
      cwd: dir,
      input: stagePatch0!,
    });

    const indexAfterStage = execFileSync("git", ["show", ":crlf.txt"], {
      cwd: dir,
      encoding: "utf8",
    });
    expect(indexAfterStage).toContain("beta MODIFIED\r\n");
    expect(indexAfterStage).toContain("theta\r\n");

    const statesAfterStage = computeHunkStagingStates(
      headContent,
      indexAfterStage,
      wtContent,
      model.hunks,
      false,
    );
    expect(statesAfterStage.map((s) => s.state)).toEqual(["checked", "unchecked"]);

    const unstagePatch0 = buildHunkPatch({
      path: "crlf.txt",
      mode: "unstage",
      oldRaw: headContent,
      indexRaw: indexAfterStage,
      newRaw: wtContent,
      hunk: model.hunks[0]!,
      stagingInfo: statesAfterStage[0],
    });
    execFileSync("git", ["apply", "--cached", "--reverse", "--unidiff-zero", "--recount"], {
      cwd: dir,
      input: unstagePatch0!,
    });
    expect(execFileSync("git", ["show", ":crlf.txt"], { cwd: dir, encoding: "utf8" })).toBe(
      headContent,
    );

    const revertPatch1 = buildHunkPatch({
      path: "crlf.txt",
      mode: "revert",
      oldRaw: headContent,
      indexRaw: headContent,
      newRaw: wtContent,
      hunk: model.hunks[1]!,
    });
    execFileSync("git", ["apply", "--reverse", "--unidiff-zero", "--recount"], {
      cwd: dir,
      input: revertPatch1!,
    });
    const wtAfterRevert = readFileSync(join(dir, "crlf.txt"), "utf8");
    expect(wtAfterRevert).toContain("beta MODIFIED\r\n");
    expect(wtAfterRevert).toContain("theta\r\n");
  });

  it("maps pure insertion right after a staged modification without matching the preceding modification", () => {
    const dir = makeTempGitRepo();
    const headContent = ["line 1", "line 2", "line 3", "line 4", "line 5", ""].join("\n");
    writeFileSync(join(dir, "insert.ts"), headContent, "utf8");
    execFileSync("git", ["add", "insert.ts"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

    // Hunk 0 modifies line 1..2 ([0, 2)); blank/unchanged? Wait: make line 3 unchanged, or pure insertion right at line 2:
    // Actually if hunk 0 modifies [0, 2) and line 2 is unchanged, hunk 1 can be a pure insertion after line 2 ([3, 3)),
    // OR even right at boundary [2, 2) if we construct a pure insertion hunk directly at index 2 after [0, 2) is staged.
    const wtContent = [
      "line 1 MOD",
      "line 2 MOD",
      "line 2 EXTRA",
      "line 3",
      "inserted A",
      "inserted B",
      "line 4",
      "line 5",
      "",
    ].join("\n");
    writeFileSync(join(dir, "insert.ts"), wtContent, "utf8");

    const model = buildComparisonModel(headContent, wtContent);
    expect(model.hunks.length).toBe(2);
    // Hunk 0: [0, 2) -> [0, 3); Hunk 1: pure insertion [3, 3) -> [4, 6)
    expect(model.hunks[1]!.startLine1).toBe(3);
    expect(model.hunks[1]!.endLine1).toBe(3);

    // Stage hunk 0 only, then also test boundary insertion right at `endLine1` of a staged modification.
    const initialStates = computeHunkStagingStates(
      headContent,
      headContent,
      wtContent,
      model.hunks,
      false,
    );
    const patch0 = buildHunkPatch({
      path: "insert.ts",
      mode: "stage",
      oldRaw: headContent,
      indexRaw: headContent,
      newRaw: wtContent,
      hunk: model.hunks[0]!,
      stagingInfo: initialStates[0],
    });
    execFileSync("git", ["apply", "--cached", "--unidiff-zero", "--recount"], {
      cwd: dir,
      input: patch0!,
    });
    const indexAfter0 = execFileSync("git", ["show", ":insert.ts"], {
      cwd: dir,
      encoding: "utf8",
    });

    // Synthetic pure insertion hunk right at boundary `startLine1 === 2, endLine1 === 2`
    // immediately following staged `[0, 2)` in index must map to empty `[3, 3)` ("unchecked"),
    // NOT collide with `[0, 3)` ("checked"/"partial").
    const boundaryHunk = {
      index: 0,
      kind: "added" as const,
      startLine1: 2,
      endLine1: 2,
      startLine2: 3,
      endLine2: 4,
      fragment: {
        startLine1: 2,
        endLine1: 2,
        startLine2: 3,
        endLine2: 4,
        startOffset1: 0,
        endOffset1: 0,
        startOffset2: 0,
        endOffset2: 0,
        inner: null,
      },
    };
    const boundaryStates = computeHunkStagingStates(
      headContent,
      indexAfter0,
      [
        "line 1 MOD",
        "line 2 MOD",
        "line 2 EXTRA",
        "BOUNDARY INS",
        "line 3",
        "line 4",
        "line 5",
        "",
      ].join("\n"),
      [boundaryHunk],
      false,
    );
    expect(boundaryStates[0]).toEqual({ state: "unchecked", indexStart: 3, indexEnd: 3 });
  });

  it("falls back gracefully when comparison hits DiffTooBigError", () => {
    // Each token appears twice on both sides (so discardUnique keeps all lines and Patience uniqueLCS
    // finds no unique anchors), while reversing order pushes Myers edit distance past DELTA_THRESHOLD_SIZE.
    const pairs = 5_500;
    const count = pairs * 2;
    const oldBig = Array.from({ length: count }, (_, i) => `tok-${i >> 1}`).join("\n");
    const newBig = Array.from({ length: count }, (_, i) => `tok-${(count - 1 - i) >> 1}`).join(
      "\n",
    );
    const indexBig = Array.from(
      { length: count },
      (_, i) => `tok-${((count - 1 - i) >> 1) ^ 1}`,
    ).join("\n");

    const model = buildComparisonModel(oldBig, newBig);
    expect(model.hunks).toHaveLength(1);
    expect(model.hunks[0]!.startLine1).toBe(0);
    expect(model.hunks[0]!.endLine1).toBe(count);
    expect(model.hunks[0]!.startLine2).toBe(0);
    expect(model.hunks[0]!.endLine2).toBe(count);

    const states = computeHunkStagingStates(oldBig, indexBig, newBig, model.hunks, false);
    expect(states).toEqual([{ state: "partial", indexStart: 0, indexEnd: count }]);
  }, 30_000);
});

describe("git-tree-model unified tri-state tree", () => {
  it("merges staged/unstaged/untracked entries and computes recursive tri-state rollups", () => {
    const status: WebGitStatusResult = {
      isGitRepo: true,
      repoRoot: "/repo",
      branch: "main",
      ahead: 0,
      behind: 0,
      staged: [
        { path: "src/a.ts", status: "modified", additions: 2, deletions: 1 },
        { path: "src/b.ts", status: "modified", additions: 1, deletions: 0 },
      ],
      unstaged: [
        { path: "src/b.ts", status: "modified", additions: 3, deletions: 0 },
        { path: "src/c.ts", status: "modified", additions: 4, deletions: 2 },
        { path: "notes/todo.md", status: "untracked" },
      ],
      conflicted: [],
      stagedTotals: { additions: 3, deletions: 1 },
      unstagedTotals: { additions: 7, deletions: 2 },
      canWrite: true,
    };

    const unified = buildRepoUnifiedChanges(status, "/repo");
    expect(unified.tracked.map((f) => [f.path, f.stagedState])).toEqual([
      ["src/a.ts", "checked"],
      ["src/b.ts", "partial"],
      ["src/c.ts", "unchecked"],
    ]);
    expect(unified.untracked.map((f) => f.path)).toEqual(["notes/todo.md"]);
    expect(unified.trackedCheckState).toBe("partial");
    expect(unified.untrackedCheckState).toBe("unchecked");
    expect(unified.checkedCount).toBe(2);
    expect(lookupFileStagingState(status, "src/b.ts")).toBe("partial");

    const targets = flattenAllChangeTargets([], {}, status);
    expect(targets.map((t) => `${t.scope}:${t.path}`)).toEqual([
      "head:src/a.ts",
      "head:src/b.ts",
      "head:src/c.ts",
      "head:notes/todo.md",
    ]);
  });

  it("denoises long flat-list directory paths and computes 5-block diffstat bars", () => {
    expect(formatCompactDirHint("README.md")).toBe("");
    expect(formatCompactDirHint("src/a.ts")).toBe("src");
    expect(formatCompactDirHint("src/client/git/GitDiffView.tsx", 2)).toBe("…/client/git");
    expect(formatCompactDirHint("a/b/c.ts", 2)).toBe("a/b");

    expect(computeDiffStatBlocks(0, 0)).toEqual({ added: 0, deleted: 0, neutral: 0 });
    expect(computeDiffStatBlocks(2, 1)).toEqual({ added: 2, deleted: 1, neutral: 2 });
    expect(computeDiffStatBlocks(40, 5)).toEqual({ added: 4, deleted: 1, neutral: 0 });
    expect(computeDiffStatBlocks(100, 1)).toEqual({ added: 4, deleted: 1, neutral: 0 });
    expect(computeDiffStatBlocks(0, 12)).toEqual({ added: 0, deleted: 5, neutral: 0 });
  });
});

describe("unchanged fold expansion (+20 step & global toggle)", () => {
  it("steps +20 lines up/down respecting file edges and clears folds when expandAllUnchanged is on", () => {
    const folds: readonly UnchangedFoldRegion[] = [
      { id: "top", startLine1: 0, endLine1: 30, startLine2: 0, endLine2: 30, lineCount: 30 },
      { id: "mid", startLine1: 35, endLine1: 85, startLine2: 35, endLine2: 85, lineCount: 50 },
      { id: "bot", startLine1: 90, endLine1: 120, startLine2: 90, endLine2: 120, lineCount: 30 },
    ];

    const initial = resolveActiveFolds(folds, {}, false, 120);
    expect(initial).toHaveLength(3);
    expect(initial[0]!.canExpandUp).toBe(true);
    expect(initial[0]!.canExpandDown).toBe(false);
    expect(initial[1]!.canExpandUp).toBe(true);
    expect(initial[1]!.canExpandDown).toBe(true);
    expect(initial[2]!.canExpandUp).toBe(false);
    expect(initial[2]!.canExpandDown).toBe(true);

    // Step middle fold down (+20) and up (+20) -> 10 remaining -> no more step buttons.
    let exp: Record<string, FoldExpansionState | undefined> = {};
    exp = stepExpandFold(exp, folds[1]!, "down", FOLD_EXPAND_STEP);
    exp = stepExpandFold(exp, folds[1]!, "up", FOLD_EXPAND_STEP);
    const afterTwoSteps = resolveActiveFolds(folds, exp, false, 120);
    const midSlice = afterTwoSteps.find((s) => s.id === "mid")!;
    expect(midSlice.startLine1).toBe(55);
    expect(midSlice.endLine1).toBe(65);
    expect(midSlice.remainingLines).toBe(10);
    expect(midSlice.canExpandUp).toBe(false);
    expect(midSlice.canExpandDown).toBe(false);

    // One more step finishes expanding the fold completely.
    exp = stepExpandFold(exp, folds[1]!, "down", FOLD_EXPAND_STEP);
    expect(resolveActiveFolds(folds, exp, false, 120).some((s) => s.id === "mid")).toBe(false);

    // Global expand-all removes all fold slices.
    expect(resolveActiveFolds(folds, {}, true, 120)).toEqual([]);
  });
});

describe("Git workbench UX helpers (sync banner, commit box, branch menu)", () => {
  it("resolves sync banner priority cleanly (conflict > diverged > ahead > noUpstream > null)", () => {
    const base: WebGitStatusResult = {
      isGitRepo: true,
      repoRoot: "/repo",
      branch: "main",
      headSha: "abcdef1234567",
      upstream: "origin/main",
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [],
      conflicted: [],
      stagedTotals: { additions: 0, deletions: 0 },
      unstagedTotals: { additions: 0, deletions: 0 },
      canWrite: true,
    };

    expect(resolveSyncBannerKind(base)).toBeNull();
    expect(resolveSyncBannerKind({ ...base, upstream: undefined })).toBe("noUpstream");
    expect(resolveSyncBannerKind({ ...base, ahead: 2 })).toBe("ahead");
    expect(resolveSyncBannerKind({ ...base, ahead: 2, behind: 3 })).toBe("diverged");
    expect(
      resolveSyncBannerKind({
        ...base,
        ahead: 2,
        behind: 3,
        conflicted: [{ path: "a.ts", status: "conflicted" }],
      }),
    ).toBe("conflict");
    expect(
      resolveSyncBannerKind({
        ...base,
        inProgressOperation: "rebase",
      }),
    ).toBe("conflict");
    expect(
      resolveSyncBannerKind({
        ...base,
        inProgressOperation: "cherry-pick",
      }),
    ).toBe("conflict");
  });

  it("orders commit graph refs with priority head > tag > branch > remote", () => {
    const ordered = normalizeDisplayRefs(
      [
        { kind: "remote", name: "origin/main" },
        { kind: "branch", name: "release-1.0" },
        { kind: "tag", name: "v1.2.0" },
        { kind: "branch", name: "main" },
        { kind: "head", name: "HEAD" },
      ],
      "HEAD",
    );

    expect(ordered.map((r) => `${r.kind}:${r.label}`)).toEqual([
      "head:release-1.0",
      "tag:v1.2.0",
      "branch:main",
      "remote:origin/main",
    ]);
  });

  it("formats Amend messages, counts subject length, and inserts missing blank second line", () => {
    expect(formatCommitMessage({ subject: "feat: add sync banner", body: "details here" })).toBe(
      "feat: add sync banner\n\ndetails here",
    );
    expect(formatCommitMessage({ subject: "fix: typo" })).toBe("fix: typo");

    const okAnalysis = analyzeCommitMessage("short subject\n\nbody line");
    expect(okAnalysis).toEqual({
      subjectLength: 13,
      isOverSubjectLimit: false,
      needsBlankSecondLine: false,
    });

    const longNoBlank = `${"x".repeat(55)}\nsecond line immediately`;
    expect(analyzeCommitMessage(longNoBlank)).toEqual({
      subjectLength: 55,
      isOverSubjectLimit: true,
      needsBlankSecondLine: true,
    });
    expect(insertBlankLineAfterSubject(longNoBlank)).toBe(
      `${"x".repeat(55)}\n\nsecond line immediately`,
    );
  });

  it("validates new branch names and resolves sibling Worktree repos", () => {
    expect(isValidNewBranchName("feat/git-ux-polish")).toBe(true);
    expect(isValidNewBranchName("")).toBe(false);
    expect(isValidNewBranchName("-bad")).toBe(false);
    expect(isValidNewBranchName("feat..bad")).toBe(false);
    expect(isValidNewBranchName("has space")).toBe(false);
    expect(isValidNewBranchName("branch.lock")).toBe(false);

    const repos: readonly GitRepoDescriptor[] = [
      {
        repoRoot: "/repo",
        name: "repo",
        displayPath: "/repo",
        kind: "current",
        branch: "main",
        isMainWorktree: true,
        canWrite: true,
        removable: false,
      },
      {
        repoRoot: "/repo-wt",
        name: "repo-wt",
        displayPath: "/repo-wt",
        kind: "worktree",
        branch: "feat/demo",
        canWrite: true,
        removable: false,
      },
    ];

    expect(findWorktreeForBranch(repos, "/repo", "feat/demo")?.repoRoot).toBe("/repo-wt");
    expect(findWorktreeForBranch(repos, "/repo", "main")).toBeUndefined();
    expect(findWorktreeForBranch(repos, "/repo-wt", "main")?.repoRoot).toBe("/repo");
  });
});

describe("Center-Stage Diff review overlay layout & state rules", () => {
  it("selects inline-wide, center-overlay, or mobile-swap according to desktop/phone/width bounds", () => {
    expect(WIDE_LAYOUT_BREAKPOINT).toBe(780);
    expect(CENTER_OVERLAY_MIN_WIDTH).toBe(420);

    // Narrow desktop rightbar with visible Git tab & spacious center column -> center-overlay
    expect(
      resolveDiffPresentationMode({
        containerWidth: 360,
        isVisible: true,
        isPhone: false,
        hasCenterAnchor: true,
        centerWidth: 720,
      }),
    ).toBe("center-overlay");

    // Wide/fullscreen rightbar -> built-in inline split
    expect(
      resolveDiffPresentationMode({
        containerWidth: 780,
        isVisible: true,
        isPhone: false,
        hasCenterAnchor: true,
        centerWidth: 720,
      }),
    ).toBe("inline-wide");

    // Phone frame, narrow center column (<420), missing anchor, or hidden Git tab -> mobile-swap fallback
    expect(
      resolveDiffPresentationMode({
        containerWidth: 390,
        isVisible: true,
        isPhone: true,
        hasCenterAnchor: true,
        centerWidth: 390,
      }),
    ).toBe("mobile-swap");
    expect(
      resolveDiffPresentationMode({
        containerWidth: 360,
        isVisible: true,
        isPhone: false,
        hasCenterAnchor: true,
        centerWidth: 419,
      }),
    ).toBe("mobile-swap");
    expect(
      resolveDiffPresentationMode({
        containerWidth: 360,
        isVisible: true,
        isPhone: false,
        hasCenterAnchor: false,
        centerWidth: 800,
      }),
    ).toBe("mobile-swap");
    expect(
      resolveDiffPresentationMode({
        containerWidth: 360,
        isVisible: false,
        isPhone: false,
        hasCenterAnchor: true,
        centerWidth: 800,
      }),
    ).toBe("mobile-swap");
  });

  it("handles file re-click reopening, last-tab close, comment-sent auto-dismiss, and Escape guards", () => {
    // Never auto-opens when overlayOpen is false even if a target is selected.
    expect(
      shouldShowCenterOverlay({
        presentation: "center-overlay",
        overlayOpen: false,
        hasSelectedTarget: true,
      }),
    ).toBe(false);
    expect(
      shouldShowCenterOverlay({
        presentation: "center-overlay",
        overlayOpen: true,
        hasSelectedTarget: true,
      }),
    ).toBe(true);

    // Re-clicking an already-selected file while closed reopens center overlay.
    expect(computeOverlayStateAfterFileClick(false, "center-overlay")).toBe(true);
    expect(computeOverlayStateAfterFileClick(false, "inline-wide")).toBe(false);

    // Closing tabs keeps overlay open until the final tab is closed.
    expect(computeOverlayStateAfterTabClose(2)).toBe(true);
    expect(computeOverlayStateAfterTabClose(0)).toBe(false);

    // Submitting a line comment to chat auto-closes center overlay on success only.
    expect(computeOverlayStateAfterCommentSent(true, "center-overlay", true)).toBe(false);
    expect(computeOverlayStateAfterCommentSent(false, "center-overlay", true)).toBe(true);
    expect(computeOverlayStateAfterCommentSent(true, "inline-wide", false)).toBe(false);

    // Escape closes overlay cleanly unless another interactive layer consumes it.
    expect(shouldCloseOverlayOnEscape({ defaultPrevented: false })).toBe(true);
    expect(shouldCloseOverlayOnEscape({ defaultPrevented: true })).toBe(false);
    expect(shouldCloseOverlayOnEscape({ defaultPrevented: false, hasBlockingPopup: true })).toBe(
      false,
    );
    expect(shouldCloseOverlayOnEscape({ defaultPrevented: false, insideInlineComment: true })).toBe(
      false,
    );
    expect(shouldCloseOverlayOnEscape({ defaultPrevented: false, activeTagName: "TEXTAREA" })).toBe(
      false,
    );
    expect(shouldCloseOverlayOnEscape({ defaultPrevented: false, isContentEditable: true })).toBe(
      false,
    );
  });
});
