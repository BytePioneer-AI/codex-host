// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import { SIDEBAR_DEFAULT, SIDEBAR_MAX } from "../src/client/columns.ts";
import { createLayoutStore, saveSidebarWidth } from "../src/client/stores.ts";
import { isPhoneSidebarGestureTarget } from "../src/client/phone-sidebar-swipe.ts";

describe("sidebar width preference", () => {
  it("restores the expanded width across reloads, sidebar toggles and phone layouts", () => {
    saveSidebarWidth(188);
    try {
      const store = createLayoutStore().create();
      store.actions.setViewportWidth(1440);
      expect(store.getSnapshot().layoutInfo.sidebar).toBe(188);

      store.actions.setSidebar(320);
      store.actions.toggleSidebar();
      expect(store.getSnapshot().layoutInfo.sidebarCollapsed).toBe(true);
      store.actions.setViewportWidth(390);
      store.actions.setNarrowExpanded(true);
      store.actions.setViewportWidth(1440);
      store.actions.toggleSidebar();
      expect(store.getSnapshot().layoutInfo).toMatchObject({
        sidebar: 320,
        sidebarCollapsed: false,
      });
      // Only the completed drag survives a new store, not its transient preview.
      expect(createLayoutStore().create().getSnapshot().layoutInfo.sidebar).toBe(188);
    } finally {
      localStorage.removeItem("codexhost.sidebar.width");
    }
  });

  it.each([
    ["invalid", SIDEBAR_DEFAULT],
    ["0", SIDEBAR_DEFAULT],
    ["9999", SIDEBAR_MAX],
  ] as const)("handles a stored sidebar width of %s", (raw, expected) => {
    const key = "codexhost.sidebar.width";
    localStorage.setItem(key, raw);
    try {
      expect(createLayoutStore().create().getSnapshot().layoutInfo.sidebar).toBe(expected);
    } finally {
      localStorage.removeItem(key);
    }
  });
});

describe("phone drawer state and gesture hit-testing", () => {
  it("keeps narrowExpanded idempotently collapsed when openRightbar and drawer close run together", () => {
    const store = createLayoutStore().create();
    store.actions.setViewportWidth(390);
    store.actions.setNarrowExpanded(true);
    expect(store.getSnapshot().layoutInfo.narrowExpanded).toBe(true);

    // Child effect collapses narrowExpanded via openRightbar, then AppFrame closes idempotently.
    store.actions.openRightbar(false, false);
    expect(store.getSnapshot().layoutInfo.narrowExpanded).toBe(false);

    store.actions.setNarrowExpanded(false);
    expect(store.getSnapshot().layoutInfo.narrowExpanded).toBe(false);

    // Setting true explicitly re-opens, and repeated true calls stay idempotent.
    store.actions.setNarrowExpanded(true);
    store.actions.setNarrowExpanded(true);
    expect(store.getSnapshot().layoutInfo.narrowExpanded).toBe(true);
  });

  it("ignores setNarrowExpanded on wide desktop viewports", () => {
    const store = createLayoutStore().create();
    store.actions.setViewportWidth(1440);
    const before = store.getSnapshot().layoutInfo;

    store.actions.setNarrowExpanded(true);
    expect(store.getSnapshot().layoutInfo.narrowExpanded).toBe(false);
    expect(store.getSnapshot().layoutInfo.sidebar).toBe(before.sidebar);
  });

  it("respects protected elements inside inert subtrees via elementsFromPoint", () => {
    const frame = document.createElement("div");
    const surface = document.createElement("div");
    const inertRegion = document.createElement("div");
    inertRegion.setAttribute("inert", "");
    const input = document.createElement("input");
    const plain = document.createElement("span");
    inertRegion.append(input, plain);
    surface.append(inertRegion);
    frame.append(surface);
    document.body.append(frame);

    const orig = document.elementsFromPoint;
    try {
      document.elementsFromPoint = () => [input, inertRegion, surface, frame];
      expect(isPhoneSidebarGestureTarget(frame, surface, true, { x: 20, y: 20 })).toBe(false);

      document.elementsFromPoint = () => [plain, inertRegion, surface, frame];
      expect(isPhoneSidebarGestureTarget(frame, surface, true, { x: 20, y: 20 })).toBe(true);
    } finally {
      document.elementsFromPoint = orig;
      frame.remove();
    }
  });
});
