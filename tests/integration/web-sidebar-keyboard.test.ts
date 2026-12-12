// @vitest-environment jsdom

import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { afterEach, expect, it } from "vitest";
import {
  navigateSidebar,
  syncSidebarTabStop,
} from "../../apps/web-ui/packages/client/ui-workspace/src/client/rows/sidebar-keyboard.ts";

afterEach(() => document.body.replaceChildren());

function sidebar() {
  const tree = document.createElement("div");
  tree.innerHTML = `
    <style>[data-mark] { display: none }</style>
    <button data-row-key="head" data-mark></button>
    <button data-row-key="first"></button>
    <div data-mark><button data-row-key="child"></button></div>
    <button data-row-key="middle" data-mark></button>
    <div inert><button data-row-key="clone"></button></div>
    <button data-row-key="disabled" disabled></button>
    <button data-row-key="last"></button>
    <div hidden><button data-row-key="collapsed"></button></div>
    <div data-mark><button data-row-key="tail"></button></div>`;
  document.body.append(tree);
  return tree;
}

it.each([
  ["ArrowDown", "first", "last"],
  ["ArrowUp", "last", "first"],
  ["Home", "last", "first"],
  ["End", "first", "last"],
])("%s moves focus to a rendered row", (key, from, to) => {
  const tree = sidebar();
  for (const row of tree.querySelectorAll("button")) row.scrollIntoView = () => {};
  tree.addEventListener("keydown", (event) => {
    navigateSidebar(
      Object.assign(event, { nativeEvent: event }) as unknown as ReactKeyboardEvent<HTMLDivElement>,
    );
  });
  const start = tree.querySelector<HTMLElement>(`[data-row-key="${from}"]`)!;
  start.focus();
  start.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  expect(document.activeElement).toBe(tree.querySelector(`[data-row-key="${to}"]`));
});

it("moves the Tab entry when CSS hides the selected row's ancestor", () => {
  const tree = sidebar();
  const child = tree.querySelector<HTMLElement>('[data-row-key="child"]')!;
  const parent = child.parentElement!;
  parent.removeAttribute("data-mark");
  child.setAttribute("aria-selected", "true");
  syncSidebarTabStop(tree);
  expect(child.tabIndex).toBe(0);

  parent.setAttribute("data-mark", "");
  syncSidebarTabStop(tree);
  expect([...tree.querySelectorAll('[tabindex="0"]')]).toEqual([
    tree.querySelector('[data-row-key="first"]'),
  ]);
  expect(child.tabIndex).toBe(-1);
});
