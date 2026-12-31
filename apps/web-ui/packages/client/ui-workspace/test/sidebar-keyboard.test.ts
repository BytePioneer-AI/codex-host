import assert from "node:assert/strict";
import { it } from "node:test";
import { JSDOM } from "jsdom";
import {
  focusSidebarTabStop,
  scheduleSidebarTabStop,
} from "../src/client/rows/sidebar-keyboard.ts";

it("initializes the tree, moves the Tab entry to a focused action's row and repairs duplicates", () => {
  const { window } = new JSDOM(`
    <div data-row-key="a"><button>A</button></div>
    <div data-row-key="b"><button>B</button></div>
    <div data-row-key="c" hidden></div>`);
  const { document, Element } = window;
  Object.assign(globalThis, { document, Element });
  try {
    const tree = document.body;
    const rows = [...tree.querySelectorAll<HTMLElement>("[data-row-key]")];
    for (const row of rows) row.checkVisibility = () => true;
    const focus = (index: number) => {
      const action = rows[index]!.querySelector("button")!;
      action.focus();
      focusSidebarTabStop(tree, action);
      return rows.map((row) => row.tabIndex);
    };
    assert.deepEqual(focus(0), [0, -1, -1]);
    assert.deepEqual(focus(1), [-1, 0, -1]);
    rows[2]!.tabIndex = 0;
    assert.deepEqual(focus(0), [0, -1, -1]);
  } finally {
    Reflect.deleteProperty(globalThis, "document");
    Reflect.deleteProperty(globalThis, "Element");
    window.close();
  }
});

it("avoids synchronous checkVisibility during scheduleSidebarTabStop and verifies after paint", () => {
  const { window } = new JSDOM(`
    <div data-row-key="a"><button>A</button></div>
    <div data-row-key="b" aria-selected="true"><button>B</button></div>
    <div data-row-key="c" hidden><button>C</button></div>`);
  const { document, Element } = window;
  const frames: FrameRequestCallback[] = [];
  const timers: (() => void)[] = [];
  const prevRaf = globalThis.requestAnimationFrame;
  const prevSetTimeout = globalThis.setTimeout;
  Object.assign(globalThis, {
    document,
    Element,
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      frames.push(cb);
      return frames.length;
    },
    setTimeout: ((cb: () => void) => {
      timers.push(cb);
      return timers.length;
    }) as unknown as typeof setTimeout,
  });
  try {
    const tree = document.body;
    const rows = [...tree.querySelectorAll<HTMLElement>("[data-row-key]")];
    let visibilityChecks = 0;
    for (const [index, row] of rows.entries()) {
      row.checkVisibility = () => {
        visibilityChecks += 1;
        // Simulate row "b" being CSS-hidden (e.g. display: none) while "a" is visible.
        return index === 0;
      };
    }

    // Initial mount assigns an immediate attribute-based Tab entry without checkVisibility().
    scheduleSidebarTabStop(tree);
    assert.equal(visibilityChecks, 0);
    assert.deepEqual(
      rows.map((row) => row.tabIndex),
      [-1, 0, -1],
    );

    // Subsequent update before post-paint callback also skips checkVisibility().
    scheduleSidebarTabStop(tree);
    assert.equal(visibilityChecks, 0);
    assert.equal(frames.length, 1);

    // Post-paint verification runs checkVisibility() and repairs CSS-hidden row "b" -> "a".
    frames.shift()!(0);
    assert.equal(timers.length, 1);
    timers.shift()!();
    assert.ok(visibilityChecks > 0);
    assert.deepEqual(
      rows.map((row) => row.tabIndex),
      [0, -1, -1],
    );
  } finally {
    if (prevRaf === undefined) Reflect.deleteProperty(globalThis, "requestAnimationFrame");
    else globalThis.requestAnimationFrame = prevRaf;
    globalThis.setTimeout = prevSetTimeout;
    Reflect.deleteProperty(globalThis, "document");
    Reflect.deleteProperty(globalThis, "Element");
    window.close();
  }
});
