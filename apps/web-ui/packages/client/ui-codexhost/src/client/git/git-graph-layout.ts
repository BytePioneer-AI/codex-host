/**
 * Pure topological Git commit-graph lane layout algorithm (zero React dependency).
 * Assigns compact reusable lanes, persistent branch color indices, and SVG segment descriptors
 * for linear history, branches, merges, root commits, and paginated/truncated histories.
 */

import type { GitCommitNode } from "./git-types.ts";

export type GraphSegmentKind =
  | "vertical" // top -> bottom pass-through on same lane
  | "vertical-top" // top -> mid into this commit node
  | "vertical-bottom" // mid -> bottom out of this commit node
  | "merge-in" // (fromLane, top) -> (toLane, mid) converging into this commit
  | "branch-out"; // (fromLane, mid) -> (toLane, bottom) branching/curving out to parent lane

export interface GraphSegment {
  readonly kind: GraphSegmentKind;
  readonly fromLane: number;
  readonly toLane: number;
  readonly colorIndex: number;
}

export interface GraphLaneContinuation {
  readonly lane: number;
  readonly colorIndex: number;
}

export interface GraphCommitRow {
  readonly commit: GitCommitNode;
  readonly index: number;
  readonly lane: number;
  readonly colorIndex: number;
  readonly isMerge: boolean;
  readonly isHead: boolean;
  readonly isRoot: boolean;
  readonly segments: readonly GraphSegment[];
  /** Active lanes passing directly below this row (used to keep vertical rails unbroken when expanded). */
  readonly outgoingLanes: readonly GraphLaneContinuation[];
  readonly laneCount: number;
}

export interface GitGraphLayout {
  readonly rows: readonly GraphCommitRow[];
  readonly maxLanes: number;
}

/** Number of distinct theme-adaptive branch colors cycled by `colorIndex`. */
export const GRAPH_COLOR_COUNT = 8;

function findFreeLane(lanes: (string | null)[]): number {
  for (let i = 0; i < lanes.length; i++) {
    if (lanes[i] === null) return i;
  }
  lanes.push(null);
  return lanes.length - 1;
}

function trimTrailingNulls<T>(arr: (T | null)[]): void {
  while (arr.length > 0 && arr[arr.length - 1] === null) {
    arr.pop();
  }
}

/**
 * Compute deterministic lane placement and curve segments for a topologically ordered
 * list of commits (newest first).
 */
export function computeGitGraphLayout(commits: readonly GitCommitNode[]): GitGraphLayout {
  if (commits.length === 0) {
    return { rows: [], maxLanes: 0 };
  }

  const activeLanes: (string | null)[] = [];
  const laneColors: (number | null)[] = [];
  let nextColor = 0;
  const allocateColor = (): number => {
    const assigned = nextColor % GRAPH_COLOR_COUNT;
    nextColor += 1;
    return assigned;
  };

  const rows: GraphCommitRow[] = [];
  let maxLanes = 0;

  for (let index = 0; index < commits.length; index++) {
    const commit = commits[index]!;
    const segments: GraphSegment[] = [];

    // Snapshot active lanes entering the top of this row.
    const enteringLanes = activeLanes.slice();
    const enteringColors = laneColors.slice();

    // Find every active lane expecting this commit.
    const matchingLanes: number[] = [];
    for (let col = 0; col < enteringLanes.length; col++) {
      if (enteringLanes[col] === commit.sha) {
        matchingLanes.push(col);
      }
    }

    let lane: number;
    let colorIndex: number;
    if (matchingLanes.length > 0) {
      lane = matchingLanes[0]!;
      colorIndex = enteringColors[lane] ?? allocateColor();
    } else {
      lane = findFreeLane(activeLanes);
      colorIndex = allocateColor();
      laneColors[lane] = colorIndex;
    }

    // 1. Emit top-half / pass-through segments from entering lanes.
    for (let col = 0; col < enteringLanes.length; col++) {
      const expectedSha = enteringLanes[col];
      if (expectedSha === null || expectedSha === undefined) continue;
      const colColor = enteringColors[col] ?? 0;

      if (col === lane) {
        segments.push({
          kind: "vertical-top",
          fromLane: col,
          toLane: col,
          colorIndex,
        });
      } else if (expectedSha === commit.sha) {
        // Another branch lane converges into this commit node; free that lane.
        segments.push({
          kind: "merge-in",
          fromLane: col,
          toLane: lane,
          colorIndex: colColor,
        });
        activeLanes[col] = null;
        laneColors[col] = null;
      } else {
        segments.push({
          kind: "vertical",
          fromLane: col,
          toLane: col,
          colorIndex: colColor,
        });
      }
    }

    // Clear the commit's own slot before wiring its parents.
    activeLanes[lane] = null;
    laneColors[lane] = null;

    // 2. Wire outgoing segments to parent commits.
    const parents = commit.parents;
    if (parents.length > 0) {
      const firstParent = parents[0]!;
      const existingFirstLane = activeLanes.indexOf(firstParent);

      if (existingFirstLane !== -1 && existingFirstLane < lane) {
        // First parent is already tracked in a lane further left: curve smoothly into it
        // so the right-hand lane is freed immediately and the trunk stays compact.
        segments.push({
          kind: "branch-out",
          fromLane: lane,
          toLane: existingFirstLane,
          colorIndex,
        });
      } else {
        // Keep the first-parent trunk dead-straight on this commit's lane.
        activeLanes[lane] = firstParent;
        laneColors[lane] = colorIndex;
        segments.push({
          kind: "vertical-bottom",
          fromLane: lane,
          toLane: lane,
          colorIndex,
        });
      }

      // Secondary parents (merge commits) branch out to existing or newly allocated lanes.
      for (let p = 1; p < parents.length; p++) {
        const parentSha = parents[p]!;
        const existingParentLane = activeLanes.indexOf(parentSha);
        if (existingParentLane !== -1) {
          const targetColor = laneColors[existingParentLane] ?? colorIndex;
          segments.push({
            kind: "branch-out",
            fromLane: lane,
            toLane: existingParentLane,
            colorIndex: targetColor,
          });
        } else {
          const targetLane = findFreeLane(activeLanes);
          const targetColor = allocateColor();
          activeLanes[targetLane] = parentSha;
          laneColors[targetLane] = targetColor;
          segments.push({
            kind: "branch-out",
            fromLane: lane,
            toLane: targetLane,
            colorIndex: targetColor,
          });
        }
      }
    }

    trimTrailingNulls(activeLanes);
    trimTrailingNulls(laneColors);

    // Record active lanes continuing past the bottom edge of this row.
    const outgoingLanes: GraphLaneContinuation[] = [];
    for (let col = 0; col < activeLanes.length; col++) {
      if (activeLanes[col] !== null && activeLanes[col] !== undefined) {
        outgoingLanes.push({
          lane: col,
          colorIndex: laneColors[col] ?? 0,
        });
      }
    }

    let rowMaxLane = lane;
    for (const seg of segments) {
      if (seg.fromLane > rowMaxLane) rowMaxLane = seg.fromLane;
      if (seg.toLane > rowMaxLane) rowMaxLane = seg.toLane;
    }
    const laneCount = rowMaxLane + 1;
    if (laneCount > maxLanes) maxLanes = laneCount;

    const isHead = commit.refs.some((ref) => ref.kind === "head");
    rows.push({
      commit,
      index,
      lane,
      colorIndex,
      isMerge: parents.length > 1,
      isHead,
      isRoot: parents.length === 0,
      segments,
      outgoingLanes,
      laneCount,
    });
  }

  return { rows, maxLanes };
}
