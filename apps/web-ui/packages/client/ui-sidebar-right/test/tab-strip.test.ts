// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DockController,
  DockLayout,
  SPLIT_MINIMUMS,
  type DockLabels,
  type LayoutState,
  type PaneId,
  type TabId,
} from "@deepseek-ai/dsh-client-ui-dockkit";
import { measurePaneFits } from "../../ui-dockkit/src/components/measure.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LABELS: DockLabels = {
  emptyPane: "Empty",
  splitPane: "Split",
  splitPaneDisabled: "Split limit",
  splitPaneNarrow: "Too narrow",
  closeTab: "Close",
  closeOtherTabs: "Close others",
  closeTabsToRight: "Close right",
  closeAllTabs: "Close all",
  closeAllTabsTitle: "Close all?",
  closeAllTabsDescription: "Closes all tabs",
  cancel: "Cancel",
  addTab: "New tab",
  allTabs: "All tabs",
  dockFloat: "Dock",
  closeFloat: "Close float",
  dropZone: {
    center: "Move",
    left: "Left",
    right: "Right",
    top: "Top",
    bottom: "Bottom",
  },
};

function makeRect(x: number, y: number, width: number, height: number): DOMRect {
  return {
    x,
    y,
    left: x,
    top: y,
    right: x + width,
    bottom: y + height,
    width,
    height,
    toJSON: () => ({}),
  } as DOMRect;
}

function createControllerWithTabs(count: number): {
  controller: DockController;
  paneId: PaneId;
  tabIds: TabId[];
} {
  let seq = 0;
  const makeTab = (id: TabId) => {
    seq += 1;
    return {
      id,
      kind: "file",
      title: `Tab ${seq}`,
      address: `file://tab-${seq}`,
    };
  };
  const controller = new DockController({
    makeInitialTab: makeTab,
    makePaneTab: makeTab,
  });
  controller.setExpanded(true);
  const paneId = controller.state.activePaneId;
  for (let i = 1; i < count; i += 1) {
    controller.addTab(paneId);
  }
  const pane = controller.state.nodes[paneId];
  if (pane?.kind !== "pane") throw new Error("expected root pane");
  return { controller, paneId, tabIds: [...pane.tabs] };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root !== null) {
    act(() => {
      root?.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
});

function renderLayout(
  controller: DockController,
  state: LayoutState = controller.state,
  overrides: {
    canSplit?: boolean;
    onCloseTab?: (tabId: TabId) => void;
    onFocusTab?: (tabId: TabId) => void;
  } = {},
): HTMLDivElement {
  if (container === null) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  }
  const intents = {
    focusTab: (tabId: TabId) => {
      overrides.onFocusTab?.(tabId);
      controller.focusTab(tabId);
    },
    focusPane: (paneId: PaneId) => controller.focusPane(paneId),
    splitPane: (paneId: PaneId) => controller.splitPane(paneId),
    addTab: (paneId: PaneId) => controller.addTab(paneId),
    closeTab: (tabId: TabId) => {
      overrides.onCloseTab?.(tabId);
      controller.closeTab(tabId);
    },
    duplicateTab: (tabId: TabId) => controller.duplicateTab(tabId),
    floatTab: (tabId: TabId) => controller.floatTab(tabId),
    unfloatPane: (paneId: PaneId) => controller.unfloatPane(paneId),
    placeTab: (tabId: TabId, toPaneId: PaneId, index: number) =>
      controller.placeTab(tabId, toPaneId, index),
    dropTab: (tabId: TabId, paneId: PaneId, zone: "center" | "left" | "right" | "top" | "bottom") =>
      controller.dropTab(tabId, paneId, zone),
    moveFloat: (paneId: PaneId, x: number, y: number) => controller.moveFloat(paneId, x, y),
    resizeFloat: (
      paneId: PaneId,
      rect: {
        readonly x: number;
        readonly y: number;
        readonly width: number;
        readonly height: number;
      },
    ) => controller.resizeFloat(paneId, rect),
    resizeSplit: (splitId: LayoutState["rootId"], sizes: readonly number[]) =>
      controller.resizeSplit(splitId as never, sizes),
  };
  act(() => {
    root!.render(
      createElement(DockLayout, {
        state,
        canSplit: overrides.canSplit ?? true,
        dropZones: "horizontal",
        intents,
        labels: LABELS,
        keepMounted: () => true,
        renderTab: (tab) => createElement("div", { "data-body": tab.id }, tab.title),
      }),
    );
  });
  return container;
}

describe("DockLayout persistent TabStrip", () => {
  it("keeps the exact same TabStrip DOM node and preserves TabHost bodies across tab switches", () => {
    const { controller, paneId, tabIds } = createControllerWithTabs(4);
    const host = renderLayout(controller);

    const stripBefore = host.querySelector<HTMLElement>(`[data-dockkit-strip="${paneId}"]`);
    const stripTabsBefore = host.querySelector<HTMLElement>(
      `[data-dockkit-strip-tabs="${paneId}"]`,
    );
    const activeBodyBefore = host.querySelector<HTMLElement>(`[data-body="${tabIds[3]}"]`);
    const activeHostBefore = activeBodyBefore?.parentElement;
    expect(stripBefore).not.toBeNull();
    expect(stripTabsBefore).not.toBeNull();
    expect(activeBodyBefore).not.toBeNull();

    // Switch across tabs and re-render.
    controller.focusTab(tabIds[0]!);
    renderLayout(controller);
    controller.focusTab(tabIds[2]!);
    renderLayout(controller);
    controller.focusTab(tabIds[1]!);
    renderLayout(controller);

    const stripAfter = host.querySelector<HTMLElement>(`[data-dockkit-strip="${paneId}"]`);
    const stripTabsAfter = host.querySelector<HTMLElement>(`[data-dockkit-strip-tabs="${paneId}"]`);
    const activeBodyAfter = host.querySelector<HTMLElement>(`[data-body="${tabIds[3]}"]`);

    expect(stripAfter).toBe(stripBefore);
    expect(stripTabsAfter).toBe(stripTabsBefore);
    expect(activeBodyAfter).toBe(activeBodyBefore);
    expect(activeBodyAfter?.parentElement).toBe(activeHostBefore);
  });

  it("keeps scrollLeft unchanged when clicking an already-visible tab, and scrolls minimally for off-screen tabs", () => {
    const { controller, paneId, tabIds } = createControllerWithTabs(10);
    const host = renderLayout(controller);
    const stripTabs = host.querySelector<HTMLDivElement>(`[data-dockkit-strip-tabs="${paneId}"]`)!;

    const viewportWidth = 350;
    const tabWidth = 70;
    let currentScrollLeft = 210; // tabs 3..7 (x: 210..560) are inside viewport [210..560]

    Object.defineProperty(stripTabs, "clientWidth", {
      configurable: true,
      get: () => viewportWidth,
    });
    Object.defineProperty(stripTabs, "scrollWidth", {
      configurable: true,
      get: () => tabIds.length * tabWidth,
    });
    Object.defineProperty(stripTabs, "scrollLeft", {
      configurable: true,
      get: () => currentScrollLeft,
      set: (value: number) => {
        currentScrollLeft = Math.max(0, Math.min(tabIds.length * tabWidth - viewportWidth, value));
      },
    });
    stripTabs.getBoundingClientRect = () => makeRect(0, 0, viewportWidth, 28);

    const chips = tabIds.map((id) =>
      host.querySelector<HTMLElement>(`[data-dockkit-tab="${id}"]`)!,
    );
    chips.forEach((chip, index) => {
      chip.getBoundingClientRect = () =>
        makeRect(index * tabWidth - currentScrollLeft, 0, tabWidth, 28);
    });

    // Click already-visible tabs (indices 4, 5, 6): scrollLeft must stay at 210.
    for (const index of [4, 5, 6]) {
      const scrollBefore = stripTabs.scrollLeft;
      controller.focusTab(tabIds[index]!);
      renderLayout(controller);
      expect(stripTabs.scrollLeft).toBe(scrollBefore);
    }

    // Focus an off-screen tab to the left (index 0): scrolls flush to 0 and clears start fade.
    controller.focusTab(tabIds[0]!);
    renderLayout(controller);
    expect(stripTabs.scrollLeft).toBe(0);
    expect(stripTabs.dataset.dockkitStripScroll).toBe("end");

    // Focus an off-screen tab to the right (index 9): scrolls flush to maxScroll and clears end fade.
    controller.focusTab(tabIds[9]!);
    renderLayout(controller);
    expect(stripTabs.scrollLeft).toBe(tabIds.length * tabWidth - viewportWidth);
    expect(stripTabs.dataset.dockkitStripScroll).toBe("start");
  });

  it("uses 68px minimum chip constant and measures row-1 header + row-2 body as one pane", () => {
    expect(SPLIT_MINIMUMS.chip).toBe(68);

    const { controller, paneId } = createControllerWithTabs(2);
    const host = renderLayout(controller);
    const surface = host.querySelector<HTMLElement>("[data-dockkit-surface]")!;
    const pane = surface.querySelector<HTMLElement>(`[data-dockkit-pane="${paneId}"]`)!;
    const header = surface.querySelector<HTMLElement>(`[data-dockkit-pane-header="${paneId}"]`)!;
    const strip = surface.querySelector<HTMLElement>(`[data-dockkit-strip="${paneId}"]`)!;
    const stripTabs = surface.querySelector<HTMLElement>(`[data-dockkit-strip-tabs="${paneId}"]`)!;
    const stripFill = surface.querySelector<HTMLElement>("[data-dockkit-strip-fill]")!;

    header.getBoundingClientRect = () => makeRect(0, 0, 500, 38);
    strip.getBoundingClientRect = () => makeRect(0, 0, 500, 38);
    stripTabs.getBoundingClientRect = () => makeRect(10, 10, 160, 28);
    stripFill.getBoundingClientRect = () => makeRect(200, 10, 200, 28);
    pane.getBoundingClientRect = () => makeRect(0, 38, 500, 462);

    const fits = measurePaneFits(surface);
    expect(fits.get(paneId)).toEqual({ row: true, column: true });
  });

  it("shows the overflow menu button only on overflow and lets users switch or close tabs", () => {
    const { controller, paneId, tabIds } = createControllerWithTabs(10);
    const onCloseTab = vi.fn();
    const host = renderLayout(controller, controller.state, { onCloseTab });

    const strip = host.querySelector<HTMLDivElement>(`[data-dockkit-strip="${paneId}"]`)!;
    const stripTabs = host.querySelector<HTMLDivElement>(`[data-dockkit-strip-tabs="${paneId}"]`)!;
    const stripFill = host.querySelector<HTMLDivElement>("[data-dockkit-strip-fill]")!;

    Object.defineProperty(strip, "clientWidth", { configurable: true, get: () => 400 });
    Object.defineProperty(stripTabs, "clientWidth", { configurable: true, get: () => 300 });
    Object.defineProperty(stripTabs, "scrollWidth", { configurable: true, get: () => 700 });
    Object.defineProperty(stripFill, "clientWidth", { configurable: true, get: () => 0 });

    // Re-render to trigger useStripMetrics with real mocked widths.
    controller.addTab(paneId);
    renderLayout(controller, controller.state, { onCloseTab });

    const overflowBtn = host.querySelector<HTMLButtonElement>(
      `[data-dockkit-overflow-button="${paneId}"]`,
    );
    expect(overflowBtn).not.toBeNull();

    act(() => {
      overflowBtn!.click();
    });

    const items = document.body.querySelectorAll<HTMLButtonElement>("[data-dockkit-overflow-item]");
    expect(items.length).toBe(11);

    // Activate first tab from overflow menu.
    const firstItem = document.body.querySelector<HTMLButtonElement>(
      `[data-dockkit-overflow-item="${tabIds[0]}"]`,
    )!;
    act(() => {
      firstItem.click();
    });
    renderLayout(controller, controller.state, { onCloseTab });
    expect(
      controller.state.nodes[paneId]?.kind === "pane" && controller.state.nodes[paneId].activeTabId,
    ).toBe(tabIds[0]);

    // Reopen and close a tab from the menu.
    const btnAgain = host.querySelector<HTMLButtonElement>(
      `[data-dockkit-overflow-button="${paneId}"]`,
    )!;
    act(() => {
      btnAgain.click();
    });
    const closeBtn = document.body.querySelector<HTMLButtonElement>(
      `[data-dockkit-overflow-close="${tabIds[1]}"]`,
    )!;
    act(() => {
      closeBtn.click();
    });
    expect(onCloseTab).toHaveBeenCalledWith(tabIds[1]);
  });

  it("supports keyboard ArrowLeft/ArrowRight navigation inside the persistent strip", () => {
    const { controller, tabIds } = createControllerWithTabs(3);
    const host = renderLayout(controller);

    const firstChip = host.querySelector<HTMLElement>(`[data-dockkit-tab="${tabIds[0]}"]`)!;
    const secondChip = host.querySelector<HTMLElement>(`[data-dockkit-tab="${tabIds[1]}"]`)!;
    firstChip.focus();

    act(() => {
      firstChip.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(document.activeElement).toBe(secondChip);

    act(() => {
      secondChip.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    });
    expect(document.activeElement).toBe(firstChip);
  });
});
