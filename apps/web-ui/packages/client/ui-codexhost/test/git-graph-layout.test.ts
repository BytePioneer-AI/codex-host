import assert from "node:assert/strict";
import { computeGitGraphLayout } from "../src/client/git/git-graph-layout.ts";
import type { GitCommitNode } from "../src/client/git/git-types.ts";

type TestSuiteFn = (name: string, fn: () => void) => unknown;
const { describe, it }: { describe: TestSuiteFn; it: TestSuiteFn } = process.env.VITEST
  ? await import("vitest")
  : await import("node:test");

function makeCommit(
  sha: string,
  parents: readonly string[],
  refs: GitCommitNode["refs"] = [],
): GitCommitNode {
  return {
    sha,
    shortSha: sha.slice(0, 7),
    parents,
    subject: `Commit ${sha}`,
    authorName: "Alice",
    authoredAt: "2026-12-05T12:00:00Z",
    refs,
  };
}

describe("computeGitGraphLayout", () => {
  it("returns an empty layout for empty commit history", () => {
    const layout = computeGitGraphLayout([]);
    assert.deepEqual(layout.rows, []);
    assert.equal(layout.maxLanes, 0);
  });

  it("places linear history onto a single lane with unbroken vertical segments", () => {
    const commits = [
      makeCommit("c3", ["c2"], [{ kind: "head", name: "main" }]),
      makeCommit("c2", ["c1"]),
      makeCommit("c1", []),
    ];

    const layout = computeGitGraphLayout(commits);
    assert.equal(layout.maxLanes, 1);
    assert.deepEqual(
      layout.rows.map((r) => r.lane),
      [0, 0, 0],
    );
    assert.equal(layout.rows[0]!.isHead, true);
    assert.equal(layout.rows[0]!.isRoot, false);
    assert.deepEqual(
      layout.rows[0]!.segments.map((s) => s.kind),
      ["vertical-bottom"],
    );
    assert.deepEqual(
      layout.rows[1]!.segments.map((s) => s.kind),
      ["vertical-top", "vertical-bottom"],
    );
    assert.equal(layout.rows[2]!.isRoot, true);
    assert.deepEqual(
      layout.rows[2]!.segments.map((s) => s.kind),
      ["vertical-top"],
    );
    assert.deepEqual(layout.rows[2]!.outgoingLanes, []);
  });

  it("lays out a fork and merge cleanly in both topological orderings", () => {
    // Merge M has parents [A (main), B (feature)]; both A and B descend from Base.
    const orderBranchFirst = [
      makeCommit("M", ["A", "B"], [{ kind: "head", name: "main" }]),
      makeCommit("B", ["Base"]),
      makeCommit("A", ["Base"]),
      makeCommit("Base", []),
    ];

    const layout1 = computeGitGraphLayout(orderBranchFirst);
    assert.equal(layout1.maxLanes, 2);
    assert.equal(layout1.rows[0]!.isMerge, true);
    // Main trunk M -> A -> Base stays straight on lane 0; feature commit B sits on lane 1.
    assert.deepEqual(
      layout1.rows.map((r) => [r.commit.sha, r.lane]),
      [
        ["M", 0],
        ["B", 1],
        ["A", 0],
        ["Base", 0],
      ],
    );
    assert.ok(
      layout1.rows[0]!.segments.some(
        (s) => s.kind === "branch-out" && s.fromLane === 0 && s.toLane === 1,
      ),
    );
    assert.ok(
      layout1.rows[3]!.segments.some(
        (s) => s.kind === "merge-in" && s.fromLane === 1 && s.toLane === 0,
      ),
    );
    // Trunk color stays consistent across M, A, Base and differs from feature B.
    assert.equal(layout1.rows[0]!.colorIndex, layout1.rows[2]!.colorIndex);
    assert.equal(layout1.rows[0]!.colorIndex, layout1.rows[3]!.colorIndex);
    assert.notEqual(layout1.rows[0]!.colorIndex, layout1.rows[1]!.colorIndex);

    // Alternate topological order: [M, A, B, Base]
    const orderMainFirst = [
      makeCommit("M", ["A", "B"]),
      makeCommit("A", ["Base"]),
      makeCommit("B", ["Base"]),
      makeCommit("Base", []),
    ];
    const layout2 = computeGitGraphLayout(orderMainFirst);
    assert.equal(layout2.maxLanes, 2);
    assert.deepEqual(
      layout2.rows.map((r) => [r.commit.sha, r.lane]),
      [
        ["M", 0],
        ["A", 0],
        ["B", 1],
        ["Base", 0],
      ],
    );
    // B curves directly back into lane 0 when Base is already tracked on lane 0.
    assert.ok(
      layout2.rows[2]!.segments.some(
        (s) => s.kind === "branch-out" && s.fromLane === 1 && s.toLane === 0,
      ),
    );
  });

  it("handles multiple parallel branches and reuses freed lanes compactly", () => {
    // 3 concurrent tips (main, feat1, feat2) sharing root R, plus an octopus/chained merge.
    const commits = [
      makeCommit("tip-main", ["m1"], [{ kind: "branch", name: "main" }]),
      makeCommit("tip-f1", ["f1"], [{ kind: "branch", name: "feat-1" }]),
      makeCommit("tip-f2", ["m1"], [{ kind: "branch", name: "feat-2" }]),
      makeCommit("f1", ["m1"]),
      makeCommit("m1", ["root"]),
      makeCommit("root", []),
    ];

    const layout = computeGitGraphLayout(commits);
    assert.equal(layout.maxLanes, 3);
    assert.deepEqual(
      layout.rows.map((r) => [r.commit.sha, r.lane]),
      [
        ["tip-main", 0],
        ["tip-f1", 1],
        ["tip-f2", 2],
        ["f1", 1],
        ["m1", 0],
        ["root", 0],
      ],
    );
    // After m1 consolidates lanes, outgoingLanes has only lane 0.
    assert.equal(layout.rows[4]!.outgoingLanes.length, 1);
    assert.equal(layout.rows[4]!.outgoingLanes[0]!.lane, 0);
  });

  it("handles root commits with no parents and disjoint orphan branches", () => {
    const commits = [
      makeCommit("main-root", []),
      makeCommit("orphan-tip", ["orphan-root"], [{ kind: "branch", name: "gh-pages" }]),
      makeCommit("orphan-root", []),
    ];

    const layout = computeGitGraphLayout(commits);
    assert.equal(layout.maxLanes, 1);
    assert.equal(layout.rows[0]!.isRoot, true);
    assert.equal(layout.rows[0]!.lane, 0);
    assert.equal(layout.rows[1]!.lane, 0); // Reuses freed lane 0
    assert.equal(layout.rows[2]!.isRoot, true);
    assert.deepEqual(layout.rows[2]!.outgoingLanes, []);
  });

  it("preserves outgoing rail continuations when parent commits are truncated by pagination", () => {
    const commits = [
      makeCommit("c10", ["c9", "b2"]),
      makeCommit("c9", ["c8-outside-page"]),
      makeCommit("b2", ["b1-outside-page"]),
    ];

    const layout = computeGitGraphLayout(commits);
    assert.equal(layout.maxLanes, 2);
    const lastRow = layout.rows[2]!;
    // Both lane 0 (c8-outside-page) and lane 1 (b1-outside-page) remain active past page end.
    assert.equal(lastRow.outgoingLanes.length, 2);
    assert.ok(lastRow.segments.some((s) => s.kind === "vertical" && s.fromLane === 0));
    assert.ok(lastRow.segments.some((s) => s.kind === "vertical-bottom" && s.fromLane === 1));
  });
});
