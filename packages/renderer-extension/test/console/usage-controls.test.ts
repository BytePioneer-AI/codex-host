// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ComboBox } from "../../src/console/usage/controls.js";

function rect(left: number, right: number, top = 100, bottom = 134): DOMRect {
  return {
    x: left,
    y: top,
    left,
    right,
    top,
    bottom,
    width: right - left,
    height: bottom - top,
    toJSON: () => ({}),
  } as DOMRect;
}

function mockBox(
  element: HTMLElement,
  bounds: { left: number; right: number; clientWidth?: number; clientLeft?: number },
): void {
  vi.spyOn(element, "getBoundingClientRect").mockImplementation(() =>
    rect(bounds.left, bounds.right),
  );
  if (bounds.clientWidth !== undefined) {
    Object.defineProperty(element, "clientWidth", {
      configurable: true,
      get: () => bounds.clientWidth,
    });
  }
  if (bounds.clientLeft !== undefined) {
    Object.defineProperty(element, "clientLeft", {
      configurable: true,
      get: () => bounds.clientLeft,
    });
  }
}

function mountCombo(options?: { searchable?: boolean; signal?: AbortSignal }) {
  const controller = new AbortController();
  const page = document.createElement("main");
  page.className = "settings-page";
  page.style.overflowY = "auto";
  const combo = new ComboBox(document, {
    label: "All models",
    searchLabel: "Search",
    emptyLabel: "No matches",
    searchable: options?.searchable,
    signal: options?.signal ?? controller.signal,
    onChange: vi.fn(),
  });
  combo.update(
    [
      { key: "", label: "All models" },
      { key: "gpt-5", label: "gpt-5" },
      { key: "claude-sonnet", label: "claude-sonnet" },
    ],
    "",
  );
  page.append(combo.element);
  document.body.append(page);

  const button = combo.element.querySelector<HTMLButtonElement>(".console-usage-combo__button")!;
  const popup = combo.element.querySelector<HTMLElement>(".console-usage-combo__popup")!;
  const search = combo.element.querySelector<HTMLInputElement>(".console-usage-combo__search");
  return { controller, page, combo, button, popup, search };
}

describe("Usage ComboBox positioning and focus", () => {
  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("flips a right-edge popup to right-align inside .settings-page and clears styles on close", () => {
    const { controller, page, combo, popup } = mountCombo();
    try {
      // Inner client area is [200, 945] (15px scrollbar gutter excluded from 960).
      mockBox(page, { left: 200, right: 960, clientWidth: 745, clientLeft: 0 });
      mockBox(combo.element, { left: 760, right: 860 });
      mockBox(popup, { left: 760, right: 1120 });

      combo.open();
      expect(popup.hidden).toBe(false);
      expect(popup.style.left).toBe("auto");
      expect(popup.style.right).toMatch(/^0(px)?$/);
      expect(popup.style.maxWidth).toBe("");

      combo.close();
      expect(popup.hidden).toBe(true);
      expect(popup.style.left).toBe("");
      expect(popup.style.right).toBe("");
      expect(popup.style.maxWidth).toBe("");
    } finally {
      controller.abort();
    }
  });

  it("clamps horizontally when neither flush-left nor flush-right fits inside the container", () => {
    const { controller, page, combo, popup } = mountCombo();
    try {
      // Container inner bounds [200, 620] -> inset [208, 612], available 404px.
      // Button [320, 420], popup width 360px:
      // - left-aligned [320, 680] overflows right (> 612)
      // - right-aligned [60, 420] overflows left (< 208)
      // Clamped targetLeft = 612 - 360 = 252 => relative left = 252 - 320 = -68px.
      mockBox(page, { left: 200, right: 620, clientWidth: 420, clientLeft: 0 });
      mockBox(combo.element, { left: 320, right: 420 });
      mockBox(popup, { left: 320, right: 680 });

      combo.open();
      expect(popup.style.right).toBe("auto");
      const relativeLeft = Number.parseFloat(popup.style.left);
      const absoluteLeft = 320 + relativeLeft;
      const absoluteRight = absoluteLeft + 360;
      expect(absoluteLeft).toBeGreaterThanOrEqual(200);
      expect(absoluteRight).toBeLessThanOrEqual(620);
    } finally {
      controller.abort();
    }
  });

  it("keeps a flush-left trigger button aligned to left: 0 without adding an offset", () => {
    const { controller, page, combo, popup } = mountCombo();
    try {
      mockBox(page, { left: 252, right: 963, clientWidth: 711, clientLeft: 0 });
      mockBox(combo.element, { left: 252, right: 348 });
      mockBox(popup, { left: 252, right: 612 });

      combo.open();
      expect(popup.style.left).toBe("");
      expect(popup.style.right).toBe("");
      expect(popup.style.maxWidth).toBe("");
    } finally {
      controller.abort();
    }
  });

  it("caps popup maxWidth when container is narrower than the popup width", () => {
    const { controller, page, combo, popup } = mountCombo();
    try {
      // Container [0, 320] -> available 320px < 360px popup.
      mockBox(page, { left: 0, right: 320, clientWidth: 320, clientLeft: 0 });
      mockBox(combo.element, { left: 180, right: 280 });
      mockBox(popup, { left: 180, right: 540 });

      combo.open();
      expect(popup.style.maxWidth).toBe("320px");
      expect(popup.style.right).toBe("auto");
      const relativeLeft = Number.parseFloat(popup.style.left);
      expect(180 + relativeLeft).toBeGreaterThanOrEqual(0);
      expect(180 + relativeLeft + 320).toBeLessThanOrEqual(320);
    } finally {
      controller.abort();
    }
  });

  it("repositions an open popup on window resize and stops responding once closed", () => {
    const { controller, page, combo, popup } = mountCombo();
    try {
      let pageRight = 1000;
      let pageClientWidth = 800;
      vi.spyOn(page, "getBoundingClientRect").mockImplementation(() => rect(200, pageRight));
      Object.defineProperty(page, "clientWidth", {
        configurable: true,
        get: () => pageClientWidth,
      });
      mockBox(combo.element, { left: 560, right: 660 });
      mockBox(popup, { left: 560, right: 920 });

      // Initially [560, 920] fits inside [200, 1000].
      combo.open();
      expect(popup.style.left).toBe("");
      expect(popup.style.right).toBe("");

      // Narrow the container so [560, 920] now overflows right, and trigger resize.
      pageRight = 760;
      pageClientWidth = 560;
      window.dispatchEvent(new Event("resize"));
      expect(popup.style.left).toBe("auto");
      expect(popup.style.right).toMatch(/^0(px)?$/);

      combo.close();
      expect(popup.style.left).toBe("");
      expect(popup.style.right).toBe("");

      // Resizing while closed must not re-apply positioning styles.
      window.dispatchEvent(new Event("resize"));
      expect(popup.style.left).toBe("");
      expect(popup.style.right).toBe("");
    } finally {
      controller.abort();
    }
  });

  it("positions the popup before scrolling active option or focusing, and uses preventScroll on open/close", () => {
    const { controller, page, combo, button, popup, search } = mountCombo();
    try {
      mockBox(page, { left: 200, right: 960, clientWidth: 745, clientLeft: 0 });
      mockBox(combo.element, { left: 760, right: 860 });
      mockBox(popup, { left: 760, right: 1120 });

      const events: string[] = [];
      const scrollIntoView = vi.fn(function (this: Element) {
        events.push(`scrollIntoView:${popup.style.left}:${popup.style.right}`);
      });
      Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
        configurable: true,
        writable: true,
        value: scrollIntoView,
      });

      const searchFocus = vi.spyOn(search!, "focus").mockImplementation(() => {
        events.push(`searchFocus:${popup.style.left}:${popup.style.right}`);
      });
      const buttonFocus = vi.spyOn(button, "focus").mockImplementation(() => undefined);

      combo.open();
      expect(searchFocus).toHaveBeenCalledWith({ preventScroll: true });
      expect(events[0]).toMatch(/^scrollIntoView:auto:0(px)?$/);
      expect(events[1]).toMatch(/^searchFocus:auto:0(px)?$/);

      combo.close();
      expect(buttonFocus).toHaveBeenCalledWith({ preventScroll: true });

      buttonFocus.mockClear();
      combo.open();
      combo.close(false);
      expect(buttonFocus).not.toHaveBeenCalled();
    } finally {
      controller.abort();
    }
  });

  it("flips a non-searchable menu popup to left-align if default right-align would clip the left edge", () => {
    const { controller, page, combo, popup } = mountCombo({ searchable: false });
    try {
      mockBox(page, { left: 200, right: 960, clientWidth: 760, clientLeft: 0 });
      mockBox(combo.element, { left: 220, right: 300 });
      mockBox(popup, { left: 100, right: 300 });

      combo.open();
      expect(popup.style.left).toMatch(/^0(px)?$/);
      expect(popup.style.right).toBe("auto");
    } finally {
      controller.abort();
    }
  });

  it("navigates large option lists incrementally without rebuilding option nodes and preserves ARIA semantics", () => {
    const controller = new AbortController();
    const onChange = vi.fn();
    const combo = new ComboBox(document, {
      label: "Filter by project",
      searchLabel: "Search",
      emptyLabel: "No matches",
      signal: controller.signal,
      onChange,
    });
    const options = [
      { key: "", label: "All projects" },
      ...Array.from({ length: 1_600 }, (_, i) => ({
        key: `/workspace/repo-${String(i).padStart(4, "0")}`,
        label: `repo-${String(i).padStart(4, "0")}`,
        detail: `/workspace/repo-${String(i).padStart(4, "0")}`,
      })),
    ];
    combo.update(options, "");
    document.body.append(combo.element);

    const list = combo.element.querySelector<HTMLUListElement>(".console-usage-combo__list")!;
    const search = combo.element.querySelector<HTMLInputElement>(".console-usage-combo__search")!;

    try {
      combo.open();
      // Bounded initial window instead of mounting all 1,601 items at once.
      expect(list.children.length).toBeLessThan(200);
      const firstOption = list.children[0] as HTMLLIElement;
      const secondOption = list.children[1] as HTMLLIElement;
      expect(firstOption.getAttribute("aria-posinset")).toBe("1");
      expect(firstOption.getAttribute("aria-setsize")).toBe("1601");
      expect(search.getAttribute("aria-activedescendant")).toBe(firstOption.id);

      const replaceSpy = vi.spyOn(list, "replaceChildren");
      search.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      expect(replaceSpy).not.toHaveBeenCalled();
      expect(list.children[0]).toBe(firstOption);
      expect(list.children[1]).toBe(secondOption);
      expect(firstOption.classList.contains("is-active")).toBe(false);
      expect(secondOption.classList.contains("is-active")).toBe(true);
      expect(search.getAttribute("aria-activedescendant")).toBe(secondOption.id);

      // Stepping past the initial batch appends more items without replacing existing nodes.
      for (let i = 0; i < 95; i++) {
        search.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      }
      expect(replaceSpy).not.toHaveBeenCalled();
      expect(list.children.length).toBeGreaterThan(100);
      const activeId = search.getAttribute("aria-activedescendant")!;
      const activeNode = document.getElementById(activeId);
      expect(activeNode).not.toBeNull();
      expect(activeNode?.classList.contains("is-active")).toBe(true);
      expect(activeNode?.getAttribute("aria-posinset")).toBe("97");

      // Search filters the entire 1,601-item dataset in memory and renders only matching results.
      search.value = "repo-1599";
      search.dispatchEvent(new Event("input", { bubbles: true }));
      expect(list.children.length).toBe(1);
      expect(list.children[0]?.getAttribute("aria-setsize")).toBe("1");
      expect(list.children[0]?.textContent).toContain("repo-1599");

      // CJK IME composing Enter does not prematurely commit selection.
      search.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }),
      );
      expect(onChange).not.toHaveBeenCalled();

      search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      expect(onChange).toHaveBeenCalledWith("/workspace/repo-1599");

      // Re-opening with a deep option selected centers the window so active option is present.
      combo.update(options, "/workspace/repo-1400");
      combo.open();
      const deepActiveId = search.getAttribute("aria-activedescendant")!;
      const deepActiveNode = document.getElementById(deepActiveId);
      expect(deepActiveNode).not.toBeNull();
      expect(deepActiveNode?.getAttribute("aria-selected")).toBe("true");
      expect(deepActiveNode?.getAttribute("aria-posinset")).toBe("1402");
      expect(deepActiveNode?.getAttribute("aria-setsize")).toBe("1601");
    } finally {
      controller.abort();
    }
  });
});
