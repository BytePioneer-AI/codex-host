import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  activeSidebarSectionDrag,
  mergeSidebarSectionOrder,
  moveSidebarSection,
  nativeSectionOrderKey,
  pruneSidebarSectionOrder,
  sidebarSectionDropHalf,
  syncOrderHandleDraggable,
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

  it("keeps saved native sections while the Host has not confirmed the catalog", () => {
    // A partial catalog can already include some native sections.
    assert.equal(
      pruneSidebarSectionOrder([sectionB, recents, sectionA], [recents, groups, sectionA], {
        keepNativeSections: true,
      }),
      null,
    );
    // Non-native unknown keys are still dropped, and duplicates still collapse.
    assert.deepEqual(
      pruneSidebarSectionOrder(
        [sectionB, "native-section:deleted", recents, sectionB, "unknown"],
        [recents, groups],
        { keepNativeSections: true },
      ),
      [sectionB, "native-section:deleted", recents],
    );
  });

  it("prunes deleted native sections once the catalog is confirmed", () => {
    assert.deepEqual(
      pruneSidebarSectionOrder([recents, "native-section:deleted", groups], [groups, recents]),
      [recents, groups],
    );
    assert.deepEqual(
      pruneSidebarSectionOrder([recents, "native-section:deleted"], [recents], {
        keepNativeSections: false,
      }),
      [recents],
    );
  });
});

describe("syncOrderHandleDraggable", () => {
  function fakeBlock(handles: { draggable: boolean }[]) {
    const writes: boolean[] = [];
    return {
      writes,
      root: {
        querySelectorAll: () =>
          handles.map((handle) => ({
            get draggable() {
              return handle.draggable;
            },
            set draggable(value: boolean) {
              writes.push(value);
              handle.draggable = value;
            },
          })),
      },
    };
  }

  it("enables late-mounted handles and leaves matching handles untouched", () => {
    const { root, writes } = fakeBlock([
      { draggable: true },
      { draggable: false },
      { draggable: false },
    ]);
    syncOrderHandleDraggable(root, true);
    assert.deepEqual(writes, [true, true]);
  });

  it("disables every handle when mouse ordering is off", () => {
    const { root, writes } = fakeBlock([{ draggable: true }, { draggable: false }]);
    syncOrderHandleDraggable(root, false);
    assert.deepEqual(writes, [false]);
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

  it("commits a visible reorder with unconfirmed native sections in their saved slots", () => {
    const builtins = [groups, workspaces, recents];
    const saved = [recents, sectionA, groups, sectionB, workspaces];
    for (const keys of [builtins, [groups, sectionA, workspaces, recents]]) {
      const order = mergeSidebarSectionOrder(saved, keys, { keepNativeSections: true });
      const committed = moveSidebarSection(order, workspaces, recents, "before", keys);
      assert.deepEqual(
        committed,
        keys.includes(sectionA)
          ? [workspaces, recents, sectionA, sectionB, groups]
          : [workspaces, sectionA, recents, sectionB, groups],
      );
      assert.deepEqual(mergeSidebarSectionOrder(committed!, catalog), committed);
      assert.equal(moveSidebarSection(order, workspaces, groups, "after", keys), null);
    }
  });
});

it("clears the drag and its drop indicator when the source leaves the catalog", () => {
  const drag = { source: sectionA, over: { key: recents, half: "before" } };
  assert.equal(activeSidebarSectionDrag(drag, catalog, true), drag);
  assert.equal(activeSidebarSectionDrag(drag, [groups, recents], true), null);
  assert.equal(activeSidebarSectionDrag(drag, catalog, false), null);
});

it("maps a block's midpoint to before and after insertion halves", () => {
  const rect = { top: 100, height: 44 };
  assert.equal(sidebarSectionDropHalf(rect, 121.9), "before");
  assert.equal(sidebarSectionDropHalf(rect, 122), "after");
});
