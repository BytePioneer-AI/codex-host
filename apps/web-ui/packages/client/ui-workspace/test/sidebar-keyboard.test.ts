import assert from "node:assert/strict";
import { it } from "node:test";
import { JSDOM } from "jsdom";
import { focusSidebarTabStop } from "../src/client/rows/sidebar-keyboard.ts";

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
