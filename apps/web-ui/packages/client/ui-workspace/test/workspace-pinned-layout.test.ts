import assert from "node:assert/strict";
import { it } from "node:test";
import type { WorkspaceId } from "@deepseek-ai/dsh-api-workspace-controller/types";
import { canReorderWorkspaces } from "../src/client/rows/workspace-reorder.ts";
import {
  partitionRootWorkspaceGroups,
  resolveWorkspaceSectionOwners,
  sortGroupsByActivity,
} from "../src/client/rows/workspace-sections.ts";
import { UNGROUPED_KEY } from "../src/client/tree.ts";

const wid = (id: string) => id as WorkspaceId;

it("places pinned workspaces in pinned order, overrides custom sections, and restores original section or order on unpin", () => {
  const rootGroups = [
    { key: "atlas" },
    { key: "boreal" },
    { key: "compass" },
    { key: "delta" },
    { key: UNGROUPED_KEY },
  ];
  const nativeSections = [{ id: "design", workspaceIds: [wid("compass")] }];

  // Initial: Atlas pinned from Desktop; Compass in Design; Boreal & Delta in Workspaces.
  const initialPinned = ["atlas"];
  const initialOwners = resolveWorkspaceSectionOwners(nativeSections, new Set(initialPinned));
  const initial = partitionRootWorkspaceGroups(
    rootGroups,
    nativeSections,
    initialPinned,
    initialOwners.sectionOf,
  );
  assert.deepEqual(
    initial.pinnedGroups.map((g) => g.key),
    ["atlas"],
  );
  assert.deepEqual(
    initial.sectionRoots.get("design")?.map((g) => g.key),
    ["compass"],
  );
  assert.deepEqual(
    initial.workspaceRoots.map((g) => g.key),
    ["boreal", "delta"],
  );

  // Pinning Compass (from Design) and Boreal (from Workspaces) puts newest Web pin first in Pinned.
  const pinnedBoth = ["compass", "boreal", "atlas"];
  const bothOwners = resolveWorkspaceSectionOwners(nativeSections, new Set(pinnedBoth));
  const both = partitionRootWorkspaceGroups(
    rootGroups,
    nativeSections,
    pinnedBoth,
    bothOwners.sectionOf,
  );
  assert.deepEqual(
    both.pinnedGroups.map((g) => g.key),
    ["compass", "boreal", "atlas"],
  );
  assert.deepEqual(both.sectionRoots.get("design"), []);
  assert.deepEqual(
    both.workspaceRoots.map((g) => g.key),
    ["delta"],
  );
  assert.equal(bothOwners.nativeSectionOf.get("compass"), "design");

  // Unpinning Compass restores it to Design; unpinning Boreal restores its original position before Delta.
  const restoredPinned = ["atlas"];
  const restoredOwners = resolveWorkspaceSectionOwners(nativeSections, new Set(restoredPinned));
  const restored = partitionRootWorkspaceGroups(
    rootGroups,
    nativeSections,
    restoredPinned,
    restoredOwners.sectionOf,
  );
  assert.deepEqual(
    restored.pinnedGroups.map((g) => g.key),
    ["atlas"],
  );
  assert.deepEqual(
    restored.sectionRoots.get("design")?.map((g) => g.key),
    ["compass"],
  );
  assert.deepEqual(
    restored.workspaceRoots.map((g) => g.key),
    ["boreal", "delta"],
  );
});

it("blocks drag reorder between pinned and unpinned workspaces", () => {
  const workspaces = [{ workspaceId: wid("parent") }, { workspaceId: wid("sibling") }];
  const nativeSections = [{ id: "design", workspaceIds: [wid("parent")] }];
  const { sectionOf } = resolveWorkspaceSectionOwners(nativeSections, new Set(["parent"]));
  assert.equal(canReorderWorkspaces(workspaces, "parent", "sibling", { sectionOf }), false);
});

it("orders projects by latest activity and keeps projects without known activity last", () => {
  const day = 86_400_000;
  const a = { key: "a", lastActivityAt: day };
  const b = { key: "b", lastActivityAt: 2 * day };
  const c = { key: "c" };
  const d = { key: "d", lastActivityAt: day };

  assert.deepEqual(
    sortGroupsByActivity([a, b, c, d]).map((group) => group.key),
    ["b", "a", "d", "c"],
  );
  // Equal times keep the incoming manual order.
  assert.deepEqual(
    sortGroupsByActivity([d, a]).map((group) => group.key),
    ["d", "a"],
  );
});
