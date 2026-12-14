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
});
