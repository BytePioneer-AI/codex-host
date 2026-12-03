// @vitest-environment jsdom

import { act, createElement, useLayoutEffect, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  USER_BUBBLE_COLLAPSED_MAX_HEIGHT,
  useUserBubbleCollapse,
} from "../src/client/chat/use-user-bubble-collapse.ts";

// jsdom has no layout. Each bubble's height follows what MessageItem renders:
// the content capped while collapsed, vertical padding, and the toggle row.
const PADDING = 20;
const TOGGLE_ROW = 26;
const VIEWPORT = 600;

interface Layout {
  contentHeight: number;
  bubbleTop: number;
}

function bubbleHeight(bubble: Element, layout: Layout): number {
  const collapsed = bubble.hasAttribute("data-collapsed");
  const content = collapsed
    ? Math.min(layout.contentHeight, USER_BUBBLE_COLLAPSED_MAX_HEIGHT)
    : layout.contentHeight;
  return content + PADDING + (bubble.querySelector("[data-toggle]") === null ? 0 : TOGGLE_ROW);
}

function Bubble() {
  const collapse = useUserBubbleCollapse(true, "long task brief");
  return createElement(
    "div",
    {
      ref: collapse.bubbleRef,
      "data-bubble": "",
      "data-collapsed": collapse.collapsed || undefined,
    },
    createElement("div", { ref: collapse.contentRef, "data-content": "" }),
    collapse.collapsible ? createElement("div", { "data-toggle": "" }) : null,
  );
}

/** Measures in its mount commit, after the bubble's own layout effects, like the transcript virtualizer. */
function Row({ onMountCommit }: { onMountCommit: (height: number, scrollTop: number) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const bubble = ref.current!.querySelector("[data-bubble]")!;
    const scroller = ref.current!.closest<HTMLElement>("[data-conversation-scroll]")!;
    onMountCommit(bubble.getBoundingClientRect().height, scroller.scrollTop);
  }, [onMountCommit]);
  return createElement("div", { ref }, createElement(Bubble));
}

describe("user bubble collapse on mount", () => {
  const layout: Layout = { contentHeight: 0, bubbleTop: 0 };
  let scroller: HTMLDivElement;
  let root: Root;
  let scrollTop = 0;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    scrollTop = 3000;
    scroller = document.createElement("div");
    scroller.setAttribute("data-conversation-scroll", "");
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });
    const container = document.createElement("div");
    scroller.append(container);
    document.body.append(scroller);
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) {
      return this.hasAttribute("data-content") ? layout.contentHeight : 0;
    });
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      const [top, height] = this.hasAttribute("data-conversation-scroll")
        ? [0, VIEWPORT]
        : this.hasAttribute("data-bubble")
          ? [layout.bubbleTop, bubbleHeight(this, layout)]
          : [0, 0];
      return {
        x: 0,
        y: top,
        top,
        left: 0,
        bottom: top + height,
        right: 400,
        width: 400,
        height,
        toJSON: () => ({}),
      } as DOMRect;
    });
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    scroller.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function mount(): { height: number; scrollTop: number } {
    let measured = { height: Number.NaN, scrollTop: Number.NaN };
    const onMountCommit = (height: number, top: number) => {
      measured = { height, scrollTop: top };
    };
    act(() => root.render(createElement(Row, { onMountCommit })));
    return measured;
  }

  it.each([
    { name: "a long bubble above the scrollport", contentHeight: 1400, top: -2000, above: true },
    { name: "a long bubble inside the scrollport", contentHeight: 1400, top: 100, above: false },
    {
      name: "a borderline bubble above the scrollport",
      contentHeight: USER_BUBBLE_COLLAPSED_MAX_HEIGHT + 30,
      top: -2000,
      above: true,
    },
  ])("keeps the reader's view still when $name settles", ({ contentHeight, top, above }) => {
    layout.contentHeight = contentHeight;
    layout.bubbleTop = top;

    const atMount = mount();

    // The transcript virtualizer compensates for rows in the commit that mounts them.
    // A bubble that settles shorter than that pushes the reader toward the bottom.
    const settled = bubbleHeight(scroller.querySelector("[data-bubble]")!, layout);
    expect(atMount.height).toBeLessThanOrEqual(settled);
    // Growth while the bubble is above the scrollport moves everything in view.
    expect(scroller.scrollTop - atMount.scrollTop).toBe(above ? settled - atMount.height : 0);
  });
});
