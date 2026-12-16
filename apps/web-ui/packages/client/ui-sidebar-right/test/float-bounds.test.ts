// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clampFloatRect,
  DockLayout,
  FLOAT_DEFAULT_SIZE,
  floatRectAt,
  type DockIntents,
  type DockLabels,
  type FloatRect,
  type LayoutState,
  type PaneId,
  type TabId,
} from "@deepseek-ai/dsh-client-ui-dockkit";
import { readSidebarLayout, sidebarPersistencePrefix } from "../src/client/persistence.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LABELS: DockLabels = {
  addTab: "New tab",
  allTabs: "All tabs",
  floatTab: "Pop out as floating panel",
  floatDropHint: "Release to pop out",
  closeTab: "Close",
  closeOtherTabs: "Close others",
  closeTabsToRight: "Close to the right",
  closeAllTabs: "Close all",
  closeAllTabsTitle: "Close all tabs?",
  closeAllTabsDescription: "All tabs will close.",
  cancel: "Cancel",
  splitPane: "Split",
  splitPaneDisabled: "Split limit reached",
  splitPaneNarrow: "Too narrow to split",
  dockFloat: "Dock",
  closeFloat: "Close",
  emptyPane: "Empty",
  dropZone: {
    center: "Center",
    left: "Left",
    right: "Right",
    top: "Top",
    bottom: "Bottom",
  },
};

function setViewport(width: number, height: number): void {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    writable: true,
    value: height,
  });
}

function makeFloatingLayout(rect: FloatRect): LayoutState {
  const dockPane = "pane1" as PaneId;
  const floatPane = "float2" as PaneId;
  const dockTab = "tab1" as TabId;
  const floatTab = "tab2" as TabId;
  return {
    rootId: dockPane,
    activePaneId: floatPane,
    expanded: true,
    mode: "push",
    floats: [floatPane],
    nodes: {
      [dockPane]: {
        kind: "pane",
        id: dockPane,
        host: "dock",
        tabs: [dockTab],
        activeTabId: dockTab,
        rect: undefined,
      },
      [floatPane]: {
        kind: "pane",
        id: floatPane,
        host: "float",
        tabs: [floatTab],
        activeTabId: floatTab,
        rect,
      },
    },
    tabs: {
      [dockTab]: {
        id: dockTab,
        kind: "guide",
        contentId: "dsh-resource://page/guide",
        title: "Guide",
      },
      [floatTab]: {
        id: floatTab,
        kind: "text",
        contentId: "dsh-resource://file/session/s1/doc.md",
        title: "doc.md",
      },
    },
  };
}

function makeIntents(): {
  intents: DockIntents;
  floatTab: ReturnType<typeof vi.fn>;
  placeTab: ReturnType<typeof vi.fn>;
  dropTab: ReturnType<typeof vi.fn>;
  moveFloat: ReturnType<typeof vi.fn>;
  resizeFloat: ReturnType<typeof vi.fn>;
} {
  const floatTab = vi.fn();
  const placeTab = vi.fn();
  const dropTab = vi.fn();
  const moveFloat = vi.fn();
  const resizeFloat = vi.fn();
  return {
    floatTab,
    placeTab,
    dropTab,
    moveFloat,
    resizeFloat,
    intents: {
      focusTab: vi.fn(),
      focusPane: vi.fn(),
      splitPane: vi.fn(),
      addTab: vi.fn(),
      closeTab: vi.fn(),
      duplicateTab: vi.fn(),
      floatTab,
      unfloatPane: vi.fn(),
      placeTab,
      dropTab,
      moveFloat,
      resizeFloat,
      resizeSplit: vi.fn(),
    },
  };
}

afterEach(() => {
  localStorage.clear();
  document.body.innerHTML = "";
});

describe("clampFloatRect", () => {
  it("clamps off-right, off-bottom, and negative float rects into the visible viewport", () => {
    const droppedOffEdge = floatRectAt(1800, 1200, FLOAT_DEFAULT_SIZE);
    expect(clampFloatRect(droppedOffEdge, { width: 1280, height: 800 })).toEqual({
      x: 1280 - FLOAT_DEFAULT_SIZE.width,
      y: 800 - FLOAT_DEFAULT_SIZE.height,
      width: FLOAT_DEFAULT_SIZE.width,
      height: FLOAT_DEFAULT_SIZE.height,
    });

    expect(
      clampFloatRect(
        { x: -500, y: -200, width: 380, height: 300 },
        { width: 1280, height: 800 },
        52,
      ),
    ).toEqual({
      x: 0,
      y: 52,
      width: 380,
      height: 300,
    });
  });

  it("caps oversized float dimensions to fit small viewports and ignores unmeasured viewports", () => {
    expect(
      clampFloatRect({ x: 900, y: 600, width: 500, height: 400 }, { width: 360, height: 240 }, 20),
    ).toEqual({
      x: 0,
      y: 20,
      width: 360,
      height: 220,
    });

    const original = { x: 1800, y: 1200, width: 380, height: 300 };
    expect(clampFloatRect(original, { width: 0, height: 0 })).toBe(original);
  });
});

describe("readSidebarLayout persisted float recovery", () => {
  it("clamps persisted off-screen floating panes back into the viewport on restore", () => {
    setViewport(1280, 800);
    const sessionId = "session-float-recovery";
    const offscreen = makeFloatingLayout({ x: 2200, y: 1400, width: 380, height: 300 });
    localStorage.setItem(
      `${sidebarPersistencePrefix()}.${sessionId}`,
      JSON.stringify({ bySession: { [sessionId]: { layout: offscreen, minted: 2 } } }),
    );

    const restored = readSidebarLayout(sessionId);
    expect(restored).toBeDefined();
    const floatNode = restored?.layout.nodes["float2" as PaneId];
    expect(floatNode?.kind).toBe("pane");
    if (floatNode?.kind === "pane") {
      expect(floatNode.rect).toEqual({ x: 900, y: 500, width: 380, height: 300 });
    }
  });
});

describe("DockLayout floating viewport clamping", () => {
  it("renders off-screen floats inside the viewport and re-clamps when the window shrinks", () => {
    setViewport(1400, 900);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const { intents } = makeIntents();
    const state = makeFloatingLayout({ x: 1200, y: 700, width: 380, height: 300 });

    act(() => {
      root.render(
        createElement(DockLayout, {
          state,
          canSplit: true,
          intents,
          labels: LABELS,
          renderTab: (tab) => createElement("div", null, tab.title),
        }),
      );
    });

    const floatEl = container.querySelector<HTMLElement>('[data-dockkit-float="float2"]');
    expect(floatEl).not.toBeNull();
    expect(floatEl?.style.left).toBe("1020px");
    expect(floatEl?.style.width).toBe("380px");

    act(() => {
      setViewport(700, 500);
      window.dispatchEvent(new Event("resize"));
    });

    expect(floatEl?.style.left).toBe("320px");
    expect(floatEl?.style.height).toBe("300px");

    act(() => {
      root.unmount();
    });
  });

  it("clamps tab drag-to-float, floating move, and bottom-right resize gestures to viewport bounds", () => {
    setViewport(1000, 700);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const { intents, floatTab, moveFloat, resizeFloat } = makeIntents();
    const state = makeFloatingLayout({ x: 600, y: 300, width: 300, height: 250 });

    act(() => {
      root.render(
        createElement(DockLayout, {
          state,
          canSplit: true,
          intents,
          labels: LABELS,
          renderTab: (tab) => createElement("div", null, tab.title),
        }),
      );
    });

    const dockTab = container.querySelector<HTMLElement>('[data-dockkit-tab="tab1"]')!;
    act(() => {
      dockTab.dispatchEvent(
        new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 20, clientY: 20 }),
      );
      window.dispatchEvent(
        new MouseEvent("pointermove", { bubbles: true, clientX: 60, clientY: 60 }),
      );
    });
    const ghost = document.body.querySelector<HTMLElement>("[data-dockkit-drag-ghost]");
    expect(ghost?.dataset.dockkitDragFloat).toBe("true");
    expect(ghost?.textContent).toContain("Release to pop out");
    act(() => {
      window.dispatchEvent(
        new MouseEvent("pointerup", { bubbles: true, clientX: 1800, clientY: 1200 }),
      );
    });
    expect(document.body.querySelector("[data-dockkit-drag-ghost]")).toBeNull();
    expect(floatTab).toHaveBeenCalledWith("tab1", {
      x: 1000 - FLOAT_DEFAULT_SIZE.width,
      y: 700 - FLOAT_DEFAULT_SIZE.height,
      width: FLOAT_DEFAULT_SIZE.width,
      height: FLOAT_DEFAULT_SIZE.height,
    });

    const grip = container.querySelector<HTMLElement>('[data-dockkit-float-grip="float2"]')!;
    act(() => {
      grip.dispatchEvent(
        new MouseEvent("pointerdown", { bubbles: true, clientX: 650, clientY: 310 }),
      );
      window.dispatchEvent(
        new MouseEvent("pointerup", { bubbles: true, clientX: 1500, clientY: 1200 }),
      );
    });
    expect(moveFloat).toHaveBeenCalledWith("float2", 700, 450);

    const resize = container.querySelector<HTMLElement>('[data-dockkit-float-resize="float2"]')!;
    act(() => {
      resize.dispatchEvent(
        new MouseEvent("pointerdown", { bubbles: true, clientX: 900, clientY: 550 }),
      );
      window.dispatchEvent(
        new MouseEvent("pointerup", { bubbles: true, clientX: 1400, clientY: 1000 }),
      );
    });
    expect(resizeFloat).toHaveBeenCalledWith("float2", {
      x: 600,
      y: 300,
      width: 400,
      height: 400,
    });

    act(() => {
      root.unmount();
    });
  });

  it("pops out a tab from its context menu and docks a floating panel dropped onto the strip", () => {
    setViewport(1000, 700);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const { intents, floatTab, placeTab, moveFloat } = makeIntents();
    const state = makeFloatingLayout({ x: 100, y: 120, width: 380, height: 300 });

    act(() => {
      root.render(
        createElement(DockLayout, {
          state,
          canSplit: true,
          intents,
          labels: LABELS,
          renderTab: (tab) => createElement("div", null, tab.title),
        }),
      );
    });

    const dockTab = container.querySelector<HTMLElement>('[data-dockkit-tab="tab1"]')!;
    act(() => {
      dockTab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    });
    const menuFloat = document.body.querySelector<HTMLButtonElement>("[data-dockkit-menu-float]");
    expect(menuFloat).not.toBeNull();
    act(() => {
      menuFloat?.click();
    });
    expect(floatTab).toHaveBeenCalledWith("tab1", {
      x: 184,
      y: 144,
      width: FLOAT_DEFAULT_SIZE.width,
      height: FLOAT_DEFAULT_SIZE.height,
    });

    const strip = container.querySelector<HTMLElement>('[data-dockkit-strip="pane1"]')!;
    strip.getBoundingClientRect = () =>
      ({
        x: 600,
        y: 0,
        width: 400,
        height: 40,
        left: 600,
        top: 0,
        right: 1000,
        bottom: 40,
      }) as DOMRect;
    const grip = container.querySelector<HTMLElement>('[data-dockkit-float-grip="float2"]')!;
    const floatEl = container.querySelector<HTMLElement>('[data-dockkit-float="float2"]')!;
    act(() => {
      grip.dispatchEvent(
        new MouseEvent("pointerdown", { bubbles: true, clientX: 140, clientY: 130 }),
      );
      window.dispatchEvent(
        new MouseEvent("pointermove", { bubbles: true, clientX: 720, clientY: 20 }),
      );
    });
    expect(floatEl.dataset.dockkitFloatDocking).toBe("true");
    act(() => {
      window.dispatchEvent(
        new MouseEvent("pointerup", { bubbles: true, clientX: 720, clientY: 20 }),
      );
    });
    expect(placeTab).toHaveBeenCalledWith("tab2", "pane1", 1);
    expect(moveFloat).not.toHaveBeenCalled();

    act(() => {
      root.unmount();
    });
  });
});
