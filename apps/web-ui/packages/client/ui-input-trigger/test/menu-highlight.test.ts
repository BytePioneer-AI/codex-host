import { describe, expect, it } from "vitest";
import { MENU_CLOSED, menuReduce, seedGroups } from "../src/core/menu.ts";
import type { TriggerHit } from "../src/core/contract.ts";

const HIT: TriggerHit = {
  trigger: "@",
  query: "",
  quoted: false,
  position: "inline",
  span: { start: 0, end: 1, draftRev: 1 },
};

describe("menuReduce highlight priority and stability", () => {
  it("moves default highlight to a higher-priority group settling after a lower-priority group until user moves", () => {
    const seeded = seedGroups(MENU_CLOSED, [
      { name: "codexhost-child-thread", showGroupTitle: false },
      { name: "codexhost-roles", showGroupTitle: false },
    ]);
    const opened = menuReduce(seeded, { type: "hit", hit: HIT });

    // Roles settle first -> temporary default highlight is role[0].
    const afterRoles = menuReduce(opened, {
      type: "source-settled",
      generation: opened.generation,
      source: "codexhost-roles",
      items: [{ name: "reviewer", label: "Reviewer", value: "reviewer" }],
    });
    expect(afterRoles.highlight).toEqual({ source: "codexhost-roles", index: 0 });
    expect(afterRoles.highlightPinned).toBe(false);

    // Higher-priority child sessions settle next -> default highlight promotes to child[0].
    const afterChildren = menuReduce(afterRoles, {
      type: "source-settled",
      generation: opened.generation,
      source: "codexhost-child-thread",
      items: [
        { name: "child-1", label: "Child 1", value: "child-1" },
        { name: "child-2", label: "Child 2", value: "child-2" },
      ],
    });
    expect(afterChildren.highlight).toEqual({ source: "codexhost-child-thread", index: 0 });
    expect(afterChildren.highlightPinned).toBe(false);
  });

  it("preserves user-pinned highlight when another group settles and tracks candidate identity on reorder", () => {
    const seeded = seedGroups(MENU_CLOSED, [
      { name: "codexhost-child-thread", showGroupTitle: false },
      { name: "codexhost-roles", showGroupTitle: false },
    ]);
    const opened = menuReduce(seeded, { type: "hit", hit: HIT });

    const afterRoles = menuReduce(opened, {
      type: "source-settled",
      generation: opened.generation,
      source: "codexhost-roles",
      items: [
        { name: "reviewer", label: "Reviewer", value: "reviewer" },
        { name: "coder", label: "Coder", value: "coder" },
      ],
    });
    // User explicitly navigates to role[1].
    const userMoved = menuReduce(afterRoles, { type: "move", dir: 1 });
    expect(userMoved.highlight).toEqual({ source: "codexhost-roles", index: 1 });
    expect(userMoved.highlightPinned).toBe(true);

    // Child group settling late must not steal a user-pinned highlight.
    const afterChildren = menuReduce(userMoved, {
      type: "source-settled",
      generation: opened.generation,
      source: "codexhost-child-thread",
      items: [
        { name: "child-a", label: "Child A", value: "child-a" },
        { name: "child-b", label: "Child B", value: "child-b" },
      ],
    });
    expect(afterChildren.highlight).toEqual({ source: "codexhost-roles", index: 1 });

    // Hover child-a (index 0), then reorder child group to [child-b, child-a]:
    // highlight must follow child-a to index 1 so Enter never picks child-b.
    const hoveredChildA = menuReduce(afterChildren, {
      type: "hover",
      source: "codexhost-child-thread",
      index: 0,
    });
    expect(hoveredChildA.highlight).toEqual({ source: "codexhost-child-thread", index: 0 });

    const reordered = menuReduce(hoveredChildA, {
      type: "source-settled",
      generation: opened.generation,
      source: "codexhost-child-thread",
      items: [
        { name: "child-b", label: "Child B", value: "child-b" },
        { name: "child-a", label: "Child A", value: "child-a" },
      ],
    });
    expect(reordered.highlight).toEqual({ source: "codexhost-child-thread", index: 1 });
    expect(reordered.highlightPinned).toBe(true);
  });
});
