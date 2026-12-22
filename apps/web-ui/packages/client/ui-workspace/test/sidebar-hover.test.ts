import { createElement } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { JSDOM } from "jsdom";
import { AnimatedRows } from "../src/client/rows/AnimatedRows.tsx";
import { resolveHoveredRowAtPoint } from "../src/client/rows/sidebar-hover.ts";

function setupDom(html: string) {
  const dom = new JSDOM(html, { pretendToBeVisual: true });
  const { window } = dom;
  const { document, Element, HTMLElement, Node, getComputedStyle } = window;
  const rafQueue: FrameRequestCallback[] = [];
  let nextRafId = 1;
  const rafMap = new Map<number, FrameRequestCallback>();
  const requestAnimationFrame = (cb: FrameRequestCallback) => {
    const id = nextRafId++;
    rafMap.set(id, cb);
    rafQueue.push(cb);
    return id;
  };
  const cancelAnimationFrame = (id: number) => {
    rafMap.delete(id);
  };
  const matchMedia = () =>
    ({
      matches: false,
      media: "",
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList;

  const CSS = { escape: (value: string) => value.replace(/["\\]/gu, "\\$&") };
  Object.assign(window, { matchMedia, requestAnimationFrame, cancelAnimationFrame, CSS });
  Object.assign(globalThis, {
    window,
    document,
    Element,
    HTMLElement,
    Node,
    getComputedStyle,
    matchMedia,
    requestAnimationFrame,
    cancelAnimationFrame,
    CSS,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  return {
    dom,
    window,
    document,
    flushRaf() {
      const entries = [...rafMap.entries()];
      rafMap.clear();
      for (const [, cb] of entries) cb(16);
    },
    cleanup() {
      Reflect.deleteProperty(globalThis, "window");
      Reflect.deleteProperty(globalThis, "document");
      Reflect.deleteProperty(globalThis, "Element");
      Reflect.deleteProperty(globalThis, "HTMLElement");
      Reflect.deleteProperty(globalThis, "Node");
      Reflect.deleteProperty(globalThis, "getComputedStyle");
      Reflect.deleteProperty(globalThis, "matchMedia");
      Reflect.deleteProperty(globalThis, "requestAnimationFrame");
      Reflect.deleteProperty(globalThis, "cancelAnimationFrame");
      Reflect.deleteProperty(globalThis, "CSS");
      Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
      window.close();
    },
  };
}

describe("resolveHoveredRowAtPoint", () => {
  it("finds the row under a stationary pointer, including nested action buttons", () => {
    const env = setupDom(`
      <div id="list">
        <div data-row-key="session:a"><button id="btn-a">Archive</button></div>
        <div data-row-key="session:b"><button id="btn-b">Archive</button></div>
      </div>
    `);
    try {
      const list = env.document.getElementById("list") as HTMLElement;
      const rowB = env.document.querySelector('[data-row-key="session:b"]') as HTMLElement;
      const btnB = env.document.getElementById("btn-b") as HTMLElement;
      env.document.elementFromPoint = () => btnB;

      expect(resolveHoveredRowAtPoint(list, { x: 180, y: 120 }, new Map())).toBe(rowB);
    } finally {
      env.cleanup();
    }
  });

  it("ignores overlays outside the list, empty placeholders, and animating rows", () => {
    const env = setupDom(`
      <div id="list">
        <div data-row-key="empty:recent"><span>Empty</span></div>
        <div data-row-key="session:b"><span id="label-b">B</span></div>
      </div>
      <div id="popover"><button id="menu-item">Rename</button></div>
    `);
    try {
      const list = env.document.getElementById("list") as HTMLElement;
      const emptyRow = env.document.querySelector('[data-row-key="empty:recent"]') as HTMLElement;
      const rowB = env.document.querySelector('[data-row-key="session:b"]') as HTMLElement;
      const labelB = env.document.getElementById("label-b") as HTMLElement;
      const menuItem = env.document.getElementById("menu-item") as HTMLElement;

      // Covered by an open dropdown / modal outside the list
      env.document.elementFromPoint = () => menuItem;
      expect(resolveHoveredRowAtPoint(list, { x: 180, y: 120 }, new Map())).toBeNull();

      // Empty placeholder row
      env.document.elementFromPoint = () => emptyRow.firstElementChild;
      expect(resolveHoveredRowAtPoint(list, { x: 180, y: 120 }, new Map())).toBeNull();

      // Row still mid-FLIP animation
      env.document.elementFromPoint = () => labelB;
      const animating = new Map<HTMLElement, Animation>([[rowB, {} as Animation]]);
      expect(resolveHoveredRowAtPoint(list, { x: 180, y: 120 }, animating)).toBeNull();

      // Once animation finishes, row is eligible again
      expect(resolveHoveredRowAtPoint(list, { x: 180, y: 120 }, new Map())).toBe(rowB);

      // Null point or missing list
      expect(resolveHoveredRowAtPoint(list, null, new Map())).toBeNull();
      expect(resolveHoveredRowAtPoint(null, { x: 10, y: 10 }, new Map())).toBeNull();
    } finally {
      env.cleanup();
    }
  });
});

describe("AnimatedRows stationary pointer hover recovery", () => {
  function mockRowRects(container: HTMLElement) {
    const list = container.querySelector('[role="tree"]') as HTMLElement;
    list.getBoundingClientRect = () =>
      ({ top: 0, bottom: 400, left: 0, right: 260, width: 260, height: 400 }) as DOMRect;
    const rows = [...list.querySelectorAll<HTMLElement>("[data-row-key]")];
    rows.forEach((row, index) => {
      const top = index * 36;
      row.getBoundingClientRect = () =>
        ({ top, bottom: top + 36, left: 0, right: 260, width: 260, height: 36 }) as DOMRect;
    });
    return { list, rows };
  }

  it("restores data-hovered onto the replacement row after archiving without moving the pointer", () => {
    const env = setupDom(`<div id="root"></div>`);
    const container = env.document.getElementById("root") as HTMLElement;
    const root = createRoot(container);

    const renderList = (keys: string[]) => {
      act(() => {
        root.render(
          createElement(
            AnimatedRows,
            { className: "list", label: "Sessions", rowKeys: keys, ready: true, resetKey: "r1" },
            keys.map((key) =>
              createElement(
                "div",
                { key, "data-row-key": key },
                createElement("button", { type: "button" }, key),
              ),
            ),
          ),
        );
      });
    };

    try {
      renderList(["session:a", "session:b", "session:c"]);
      const { list, rows } = mockRowRects(container);
      const rowA = rows[0]!;

      // Hover over Row A via pointermove
      act(() => {
        const move = new env.window.MouseEvent("pointermove", {
          bubbles: true,
          clientX: 200,
          clientY: 18,
          buttons: 0,
        });
        Object.defineProperty(move, "pointerType", { value: "mouse" });
        rowA.dispatchEvent(move);
      });
      expect(rowA.dataset.hovered).toBe("true");

      // Click Archive on Row A (no pointermove afterwards); Row B shifts into (200, 18)
      act(() => {
        const down = new env.window.MouseEvent("pointerdown", {
          bubbles: true,
          clientX: 200,
          clientY: 18,
          buttons: 1,
        });
        Object.defineProperty(down, "pointerType", { value: "mouse" });
        rowA.dispatchEvent(down);
      });

      const rowB = rows[1]!;
      env.document.elementFromPoint = () => rowB.querySelector("button");

      renderList(["session:b", "session:c"]);

      // Hover recovers synchronously on commit onto Row B without waiting for pointermove or rAF
      expect(rowB.dataset.hovered).toBe("true");
      expect(list.dataset.glideActive).toBe("true");
    } finally {
      act(() => root.unmount());
      env.cleanup();
    }
  });

  it("does not resurrect hover after pointerleave or keyboard navigation", () => {
    const env = setupDom(`<div id="root"></div>`);
    const container = env.document.getElementById("root") as HTMLElement;
    const root = createRoot(container);

    const renderList = (keys: string[]) => {
      act(() => {
        root.render(
          createElement(
            AnimatedRows,
            { className: "list", label: "Sessions", rowKeys: keys, ready: true, resetKey: "r1" },
            keys.map((key) =>
              createElement(
                "div",
                { key, "data-row-key": key },
                createElement("button", { type: "button" }, key),
              ),
            ),
          ),
        );
      });
    };

    try {
      renderList(["session:a", "session:b"]);
      const { list, rows } = mockRowRects(container);
      const rowA = rows[0]!;

      act(() => {
        const move = new env.window.MouseEvent("pointermove", {
          bubbles: true,
          clientX: 200,
          clientY: 18,
          buttons: 0,
        });
        Object.defineProperty(move, "pointerType", { value: "mouse" });
        rowA.dispatchEvent(move);
      });
      expect(rowA.dataset.hovered).toBe("true");

      // Pointer leaves the list before the row is removed (React synthesizes onPointerLeave from pointerout)
      const rowB = rows[1]!;
      env.document.elementFromPoint = () => rowB;

      act(() => {
        list.dispatchEvent(
          new env.window.MouseEvent("pointerout", { bubbles: true, relatedTarget: null }),
        );
      });

      renderList(["session:b"]);
      mockRowRects(container);

      act(() => {
        env.flushRaf();
      });
      expect(rowB.dataset.hovered).toBeUndefined();
    } finally {
      act(() => root.unmount());
      env.cleanup();
    }
  });

  it("preserves restored hover across the scroll event caused by scroll compensation, while user scroll clears it", () => {
    const env = setupDom(`<div id="root"></div>`);
    const container = env.document.getElementById("root") as HTMLElement;
    const root = createRoot(container);
    let scrollCallbacks = 0;

    const renderList = (keys: string[]) => {
      act(() => {
        root.render(
          createElement(
            AnimatedRows,
            {
              className: "list",
              label: "Sessions",
              rowKeys: keys,
              ready: true,
              resetKey: "r1",
              onScroll: () => {
                scrollCallbacks += 1;
              },
            },
            keys.map((key) =>
              createElement(
                "div",
                { key, "data-row-key": key },
                createElement("button", { type: "button" }, key),
              ),
            ),
          ),
        );
      });
    };

    try {
      renderList(["session:above", "session:a", "session:b"]);
      const { list, rows } = mockRowRects(container);
      Object.defineProperty(list, "scrollHeight", { value: 600, configurable: true });
      Object.defineProperty(list, "clientHeight", { value: 400, configurable: true });
      list.scrollTop = 100;

      const rowAbove = rows[0]!;
      const rowA = rows[1]!;
      const rowB = rows[2]!;
      // Place rowAbove offscreen above viewport, rowA at viewport top=0 (anchor), rowB at top=36
      rowAbove.getBoundingClientRect = () =>
        ({ top: -36, bottom: 0, left: 0, right: 260, width: 260, height: 36 }) as DOMRect;
      let rowARectReads = 0;
      rowA.getBoundingClientRect = () => {
        rowARectReads += 1;
        // Before commit: top=0; after removing rowAbove (before scrollTop compensation): top=-36
        const top = rowARectReads === 1 ? 0 : -36;
        return { top, bottom: top + 36, left: 0, right: 260, width: 260, height: 36 } as DOMRect;
      };
      rowB.getBoundingClientRect = () =>
        ({ top: 36, bottom: 72, left: 0, right: 260, width: 260, height: 36 }) as DOMRect;

      act(() => {
        const move = new env.window.MouseEvent("pointermove", {
          bubbles: true,
          clientX: 200,
          clientY: 54,
          buttons: 0,
        });
        Object.defineProperty(move, "pointerType", { value: "mouse" });
        rowB.dispatchEvent(move);
      });
      expect(rowB.dataset.hovered).toBe("true");

      env.document.elementFromPoint = () => rowB.querySelector("button");
      renderList(["session:a", "session:b"]);

      // restoreScroll compensated scrollTop from 100 -> 64 and restored hover on rowB
      expect(list.scrollTop).toBe(64);
      expect(rowB.dataset.hovered).toBe("true");

      // Browser asynchronously fires scroll for the programmatic scrollTop compensation
      act(() => {
        list.dispatchEvent(new env.window.Event("scroll"));
      });
      expect(scrollCallbacks).toBe(1);
      expect(rowB.dataset.hovered).toBe("true");
      expect(list.dataset.glideActive).toBe("true");

      // Subsequent user scroll moves scrollTop and clears hover + lastPointer
      list.scrollTop = 120;
      act(() => {
        list.dispatchEvent(new env.window.Event("scroll"));
      });
      expect(scrollCallbacks).toBe(2);
      expect(rowB.dataset.hovered).toBeUndefined();
      expect(list.dataset.glideActive).toBeUndefined();

      // A later list update does not resurrect hover after user scroll
      renderList(["session:b"]);
      expect(rowB.dataset.hovered).toBeUndefined();
    } finally {
      act(() => root.unmount());
      env.cleanup();
    }
  });

  it("restores hover synchronously before FLIP transforms start so rapid archive clicks have zero delay", () => {
    const env = setupDom(`<div id="root"></div>`);
    const container = env.document.getElementById("root") as HTMLElement;
    const root = createRoot(container);

    const pendingAnimations: Array<{ onfinish: (() => void) | null; cancel: () => void }> = [];
    const installAnimate = (el: HTMLElement) => {
      el.animate = (() => {
        const anim = { onfinish: null as (() => void) | null, cancel() {} };
        pendingAnimations.push(anim);
        return anim as unknown as Animation;
      }) as HTMLElement["animate"];
    };

    const renderList = (keys: string[]) => {
      act(() => {
        root.render(
          createElement(
            AnimatedRows,
            { className: "list", label: "Sessions", rowKeys: keys, ready: true, resetKey: "r1" },
            keys.map((key) =>
              createElement(
                "div",
                { key, "data-row-key": key },
                createElement("button", { type: "button" }, key),
              ),
            ),
          ),
        );
      });
    };

    try {
      renderList(["session:a", "session:b"]);
      const { list, rows } = mockRowRects(container);
      installAnimate(list);
      for (const r of rows) installAnimate(r);
      const rowA = rows[0]!;
      const rowB = rows[1]!;

      // Hover + arm via mouse on Row A
      act(() => {
        const move = new env.window.MouseEvent("pointermove", {
          bubbles: true,
          clientX: 200,
          clientY: 18,
          buttons: 0,
        });
        Object.defineProperty(move, "pointerType", { value: "mouse" });
        rowA.dispatchEvent(move);
        const down = new env.window.MouseEvent("pointerdown", {
          bubbles: true,
          clientX: 200,
          clientY: 18,
          buttons: 1,
        });
        Object.defineProperty(down, "pointerType", { value: "mouse" });
        rowA.dispatchEvent(down);
      });

      // Archive Row A -> Row B moves from top=36 (before commit) to top=0 (after commit)
      let rowBRectReads = 0;
      rowB.getBoundingClientRect = () => {
        rowBRectReads += 1;
        // First read happens inside getSnapshotBeforeUpdate (pre-commit top=36); subsequent reads are post-commit (top=0)
        const top = rowBRectReads === 1 ? 36 : 0;
        return { top, bottom: top + 36, left: 0, right: 260, width: 260, height: 36 } as DOMRect;
      };
      env.document.elementFromPoint = () => rowB.querySelector("button");

      renderList(["session:b"]);

      // Both FLIP glide animation started AND Row B is ALREADY hovered synchronously (0ms delay)
      expect(pendingAnimations.length).toBeGreaterThanOrEqual(1);
      expect(rowB.dataset.hovered).toBe("true");
      expect(list.dataset.glideActive).toBe("true");

      // Finishing animations keeps Row B cleanly hovered
      act(() => {
        for (const anim of pendingAnimations) anim.onfinish?.();
        env.flushRaf();
      });
      expect(rowB.dataset.hovered).toBe("true");
    } finally {
      act(() => root.unmount());
      env.cleanup();
    }
  });
});
