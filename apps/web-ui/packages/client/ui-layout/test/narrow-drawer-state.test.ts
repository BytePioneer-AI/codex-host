// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest";
import { SIDEBAR_DEFAULT, SIDEBAR_MAX } from "../src/client/columns.ts";
import {
  isMobileNativeShell,
  isTouchDrawerEnvironment,
  shouldUsePhoneDrawer,
  TOUCH_DRAWER_MEDIA_QUERY,
} from "../src/client/phone-mode.ts";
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

  it.each([
    ["fold closed (890 -> 466)", 890, 466],
    ["unfolded landscape to portrait (890 -> 626)", 890, 626],
  ] as const)(
    "resets narrowExpanded when crossing down into phone width (%s)",
    (_label, from, to) => {
      const store = createLayoutStore().create();
      store.actions.setViewportWidth(from);
      store.actions.toggleSidebar();
      expect(store.getSnapshot().layoutInfo.narrowExpanded).toBe(true);

      store.actions.setViewportWidth(to);
      expect(store.getSnapshot().layoutInfo.narrowExpanded).toBe(false);
    },
  );

  it("keeps narrowExpanded when unfolding from phone drawer to mid-width and preserves 1280 <-> 890 semantics", () => {
    const store = createLayoutStore().create();
    store.actions.setViewportWidth(466);
    store.actions.setNarrowExpanded(true);

    // Unfolding from phone drawer into mid-width (640..1023) keeps the sidebar open inline.
    store.actions.setViewportWidth(890);
    expect(store.getSnapshot().layoutInfo.narrowExpanded).toBe(true);

    // Widening across SIDEBAR_AUTO_COLLAPSE (1024) still drops narrowExpanded and keeps desktop preference.
    store.actions.setViewportWidth(1280);
    expect(store.getSnapshot().layoutInfo.narrowExpanded).toBe(false);
    expect(store.getSnapshot().layoutInfo.sidebarCollapsed).toBe(false);

    // Shrinking back to 890 stays auto-collapsed without mutating desktop sidebarCollapsed.
    store.actions.setViewportWidth(890);
    expect(store.getSnapshot().layoutInfo.narrowExpanded).toBe(false);
    expect(store.getSnapshot().layoutInfo.sidebarCollapsed).toBe(false);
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

  it.each([
    ["outer screen 466px (touch)", 466, true, true],
    ["unfolded portrait 626px (touch)", 626, true, true],
    ["unfolded landscape 890px (touch)", 890, true, true],
    ["tablet wide 1024px (touch)", 1024, true, false],
    ["narrow desktop 500px (fine pointer)", 500, false, true],
    ["desktop mid-width 640px (fine pointer)", 640, false, false],
    ["desktop mid-width 890px (fine pointer)", 890, false, false],
  ] as const)("resolves drawer presentation for %s", (_label, width, touch, expected) => {
    expect(shouldUsePhoneDrawer(width, touch)).toBe(expected);
  });

  it("detects mobile native shells without misclassifying desktop shells", () => {
    const fakeWin = (props: Record<string, unknown>) =>
      ({
        matchMedia: vi.fn((query: string) => ({
          matches: false,
          media: query,
        })),
        ...props,
      }) as unknown as Window;

    expect(isMobileNativeShell(fakeWin({ __codexhostNativeHeaderChrome: { version: 1 } }))).toBe(
      true,
    );
    expect(isMobileNativeShell(fakeWin({ __codexhostMobileHostSwitcher: {} }))).toBe(true);
    expect(
      isMobileNativeShell(
        fakeWin({ __CODEXHOST_DESKTOP_SHELL__: true, __codexhostMobileHostSwitcher: {} }),
      ),
    ).toBe(false);
    expect(
      isTouchDrawerEnvironment(
        fakeWin({
          matchMedia: vi.fn((query: string) => ({
            matches: query === TOUCH_DRAWER_MEDIA_QUERY,
            media: query,
          })),
        }),
      ),
    ).toBe(true);
    expect(isTouchDrawerEnvironment(fakeWin({}))).toBe(false);
  });
});
