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
  transferY,
} from "../src/client/git/diff-ribbons.ts";
import {
  buildRepoUnifiedChanges,
  flattenAllChangeTargets,
  lookupFileStagingState,
} from "../src/client/git/git-tree-model.ts";
import type { WebGitStatusResult } from "../src/client/git/git-workbench-types.ts";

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
});
