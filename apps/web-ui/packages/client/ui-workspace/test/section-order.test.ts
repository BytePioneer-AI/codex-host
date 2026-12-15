import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  mergeSidebarSectionOrder,
  moveSidebarSection,
  nativeSectionOrderKey,
  pruneSidebarSectionOrder,
  sidebarSectionDropHalf,
} from "../src/client/rows/section-order.ts";

const groups = "groups";
const workspaces = "workspaces";
const recents = "recents";
const sectionA = nativeSectionOrderKey("a");
const sectionB = nativeSectionOrderKey("b");
const catalog = [groups, sectionA, sectionB, workspaces, recents];

describe("mergeSidebarSectionOrder", () => {
  it("uses the default order until the browser saves one", () => {
    assert.deepEqual(mergeSidebarSectionOrder(undefined, catalog), catalog);
    assert.deepEqual(mergeSidebarSectionOrder([], catalog), catalog);
  });

  it("keeps the saved order and inserts a new section beside its default neighbor", () => {
    const saved = [recents, groups, sectionB];
    assert.deepEqual(mergeSidebarSectionOrder(saved, catalog), [
      recents,
      groups,
      sectionA,
      sectionB,
      workspaces,
    ]);
  });

  it("drops unknown and duplicate keys from persisted data", () => {
    assert.deepEqual(
      mergeSidebarSectionOrder([recents, "native-section:deleted", groups, groups], catalog),
      [recents, groups, sectionA, sectionB, workspaces],
    );
  });
});

describe("pruneSidebarSectionOrder", () => {
  it("keeps a section the current filter hides as long as the catalog still has it", () => {
    const saved = [sectionB, recents, groups, sectionA, workspaces];
    assert.equal(pruneSidebarSectionOrder(saved, catalog), null);
  });

  it("removes deleted sections and duplicates after the catalog settles", () => {
    assert.deepEqual(
      pruneSidebarSectionOrder(
        [recents, "native-section:deleted", groups, groups],
        [groups, sectionA, workspaces, recents],
      ),
      [recents, groups],
    );
    assert.equal(pruneSidebarSectionOrder([groups, recents], catalog), null);
  });
});

describe("moveSidebarSection", () => {
  it("moves a block before or after another block", () => {
    assert.deepEqual(moveSidebarSection(catalog, groups, sectionB, "after"), [
      sectionA,
      sectionB,
      groups,
      workspaces,
      recents,
    ]);
    assert.deepEqual(moveSidebarSection(catalog, recents, sectionA, "before"), [
      groups,
      recents,
      sectionA,
      sectionB,
      workspaces,
    ]);
  });

  it("returns null for no-op or unknown drops", () => {
    assert.equal(moveSidebarSection(catalog, groups, sectionA, "before"), null);
    assert.equal(moveSidebarSection(catalog, groups, groups, "after"), null);
    assert.equal(moveSidebarSection(catalog, "missing", sectionA, "before"), null);
    assert.equal(moveSidebarSection(catalog, groups, "missing", "before"), null);
  });
});

it("maps a block's midpoint to before and after insertion halves", () => {
  const rect = { top: 100, height: 44 };
  assert.equal(sidebarSectionDropHalf(rect, 121.9), "before");
  assert.equal(sidebarSectionDropHalf(rect, 122), "after");
});
