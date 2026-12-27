// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import {
  CENTER_MIN,
  computeColumns,
  RIGHTBAR_DEFAULT_RATIO,
  RIGHTBAR_MAX_RATIO,
  SIDEBAR_COLLAPSED,
} from "../src/client/columns.ts";
import { LayoutController, type MainPanelId } from "../src/client/service.ts";
import {
  createLayoutStore,
  isRightbarFocusActive,
  resolveEffectiveRightbarWidth,
  resolveEffectiveSidebarCollapsed,
} from "../src/client/stores.ts";

const GROUP_PANEL = "codexhost-group-chat" as MainPanelId;

function createHarness(viewportWidth = 1440) {
  const store = createLayoutStore().create();
  store.actions.setViewportWidth(viewportWidth);
  const panels = new Set<MainPanelId>([GROUP_PANEL]);
  const controller = new LayoutController(store.actions, (id) => panels.has(id), {
    getSnapshot: () => store.getSnapshot().panelInfo,
    subscribe: (listener) => store.subscribe(listener),
  });
  return { store, controller };
}

describe("temporary rightbar focus policy", () => {
  it("temporarily collapses left sidebar and widens rightbar on desktop without mutating saved preferences", () => {
    const { store, controller } = createHarness(1440);
    const savedDefault = Math.round(1440 * RIGHTBAR_DEFAULT_RATIO);

    controller.openRightbar(true, false);
    expect(store.getSnapshot().layoutInfo.sidebarCollapsed).toBe(false);
    expect(store.getSnapshot().layoutInfo.rightbar).toBe(savedDefault);

    controller.setRightbarFocus({ collapseSidebar: true, minWidthRatio: 0.62 });
    const focused = store.getSnapshot().layoutInfo;
    expect(isRightbarFocusActive(focused)).toBe(true);
    expect(resolveEffectiveSidebarCollapsed(focused)).toBe(true);
    expect(resolveEffectiveRightbarWidth(focused)).toBe(Math.round(1440 * 0.62));
    // Saved preferences remain intact.
    expect(focused.sidebarCollapsed).toBe(false);
    expect(focused.rightbar).toBe(savedDefault);

    const cols = computeColumns(
      focused.viewportWidth,
      resolveEffectiveSidebarCollapsed(focused) ? 0 : focused.sidebar,
      resolveEffectiveRightbarWidth(focused),
      SIDEBAR_COLLAPSED,
    );
    expect(cols.sidebar).toBe(SIDEBAR_COLLAPSED);
    expect(cols.rightbar).toBe(Math.round(1440 * 0.62));
    expect(cols.center).toBeGreaterThanOrEqual(CENTER_MIN);

    // Clearing focus restores the original three-column state losslessly.
    controller.setRightbarFocus(null);
    const restored = store.getSnapshot().layoutInfo;
    expect(isRightbarFocusActive(restored)).toBe(false);
    expect(resolveEffectiveSidebarCollapsed(restored)).toBe(false);
    expect(resolveEffectiveRightbarWidth(restored)).toBe(savedDefault);
  });

  it("widens up to RIGHTBAR_MAX_RATIO on takeover while preserving CENTER_MIN and returns on handback", () => {
    const { store, controller } = createHarness(1440);
    controller.openRightbar(true, false);
    controller.setRightbarFocus({ collapseSidebar: true, minWidthRatio: 0.62 });

    controller.setRightbarFocus({ collapseSidebar: true, minWidthRatio: 0.7 });
    const takeoverInfo = store.getSnapshot().layoutInfo;
    const requested = resolveEffectiveRightbarWidth(takeoverInfo);
    expect(requested).toBe(Math.round(1440 * RIGHTBAR_MAX_RATIO));

    // Web rail (56px): rightbar is bounded by viewport - rail - CENTER_MIN so center stays >= 400px.
    const webCols = computeColumns(1440, 0, requested, SIDEBAR_COLLAPSED);
    expect(webCols.center).toBe(CENTER_MIN);
    expect(webCols.rightbar).toBe(1440 - SIDEBAR_COLLAPSED - CENTER_MIN);

    // Zero-width desktop collapse (macOS/Windows titlebar): rightbar hits full 70% cap.
    const desktopCols = computeColumns(1440, 0, requested, 0);
    expect(desktopCols.rightbar).toBe(1440 * RIGHTBAR_MAX_RATIO);
    expect(desktopCols.center).toBeGreaterThanOrEqual(CENTER_MIN);

    // Handing back lowers width smoothly to browse ratio without losing focus.
    controller.setRightbarFocus({ collapseSidebar: true, minWidthRatio: 0.62 });
    expect(resolveEffectiveRightbarWidth(store.getSnapshot().layoutInfo)).toBe(
      Math.round(1440 * 0.62),
    );
  });

  it("never shrinks a user's wider saved rightbar width during browse focus", () => {
    const { store, controller } = createHarness(1440);
    controller.openRightbar(true, false);
    store.actions.setRightbar(950);

    controller.setRightbarFocus({ collapseSidebar: true, minWidthRatio: 0.62 });
    expect(resolveEffectiveRightbarWidth(store.getSnapshot().layoutInfo)).toBe(950);
  });

  it("expands the left sidebar on the first manual toggleSidebar() and does not re-collapse it", () => {
    const { store, controller } = createHarness(1440);
    controller.openRightbar(true, false);
    controller.setRightbarFocus({ collapseSidebar: true, minWidthRatio: 0.62 });
    expect(resolveEffectiveSidebarCollapsed(store.getSnapshot().layoutInfo)).toBe(true);

    // First manual toggle expands immediately instead of flipping an already-hidden preference.
    controller.toggleSidebar();
    const afterToggle = store.getSnapshot().layoutInfo;
    expect(resolveEffectiveSidebarCollapsed(afterToggle)).toBe(false);
    expect(afterToggle.sidebarCollapsed).toBe(false);
    expect(afterToggle.rightbarFocusSidebarBroken).toBe(true);

    // Upgrading to takeover ratio must not fight the user by re-collapsing the sidebar.
    controller.setRightbarFocus({ collapseSidebar: true, minWidthRatio: 0.7 });
    expect(resolveEffectiveSidebarCollapsed(store.getSnapshot().layoutInfo)).toBe(false);

    // Also works when the user had manually collapsed the sidebar prior to entering focus.
    controller.setRightbarFocus(null);
    controller.toggleSidebar();
    expect(store.getSnapshot().layoutInfo.sidebarCollapsed).toBe(true);
    controller.setRightbarFocus({ collapseSidebar: true, minWidthRatio: 0.62 });
    controller.toggleSidebar();
    expect(resolveEffectiveSidebarCollapsed(store.getSnapshot().layoutInfo)).toBe(false);
  });

  it("respects a manual rightbar drag during focus and resets the override on closeRightbar()", () => {
    const { store, controller } = createHarness(1440);
    const disposePanel = controller.registerPanelRightbarDefault(GROUP_PANEL, "min");
    controller.openRightbar(true, false);
    controller.setRightbarFocus({ collapseSidebar: true, minWidthRatio: 0.62 });

    // Stale slot drag must be ignored and keep focus intact.
    store.actions.setRightbar(500, GROUP_PANEL);
    expect(store.getSnapshot().layoutInfo.rightbarFocusWidthBroken).toBe(false);
    expect(resolveEffectiveRightbarWidth(store.getSnapshot().layoutInfo)).toBe(
      Math.round(1440 * 0.62),
    );

    // Matching slot drag immediately adopts the user's width and releases temporary widening.
    store.actions.setRightbar(580, null);
    expect(store.getSnapshot().layoutInfo.rightbar).toBe(580);
    expect(store.getSnapshot().layoutInfo.rightbarFocusWidthBroken).toBe(true);
    expect(resolveEffectiveRightbarWidth(store.getSnapshot().layoutInfo)).toBe(580);

    // Takeover policy update does not snap the rightbar back over the user's manual drag.
    controller.setRightbarFocus({ collapseSidebar: true, minWidthRatio: 0.7 });
    expect(resolveEffectiveRightbarWidth(store.getSnapshot().layoutInfo)).toBe(580);

    // Closing rightbar clears focus & broken flags; saved manual width stays 580.
    controller.closeRightbar();
    expect(store.getSnapshot().layoutInfo.rightbarFocus).toBeNull();
    expect(store.getSnapshot().layoutInfo.rightbarFocusWidthBroken).toBe(false);
    expect(store.getSnapshot().layoutInfo.rightbarFocusSidebarBroken).toBe(false);
    expect(store.getSnapshot().layoutInfo.rightbar).toBe(580);

    // Reopening and re-entering focus starts fresh.
    controller.openRightbar(true, false);
    controller.setRightbarFocus({ collapseSidebar: true, minWidthRatio: 0.62 });
    expect(resolveEffectiveRightbarWidth(store.getSnapshot().layoutInfo)).toBe(
      Math.round(1440 * 0.62),
    );

    disposePanel();
  });

  it("suspends focus during fullscreen and resumes when exiting fullscreen", () => {
    const { store, controller } = createHarness(1440);
    controller.openRightbar(true, false);
    controller.setRightbarFocus({ collapseSidebar: true, minWidthRatio: 0.62 });
    expect(isRightbarFocusActive(store.getSnapshot().layoutInfo)).toBe(true);

    controller.openRightbar(true, true);
    expect(isRightbarFocusActive(store.getSnapshot().layoutInfo)).toBe(false);
    expect(store.getSnapshot().layoutInfo.rightbarFocus).toEqual({
      collapseSidebar: true,
      minWidthRatio: 0.62,
    });

    controller.openRightbar(true, false);
    expect(isRightbarFocusActive(store.getSnapshot().layoutInfo)).toBe(true);
    expect(resolveEffectiveRightbarWidth(store.getSnapshot().layoutInfo)).toBe(
      Math.round(1440 * 0.62),
    );
  });

  it.each([900, 390])("leaves narrow and phone viewports (%dpx) unaffected", (viewportWidth) => {
    const { store, controller } = createHarness(viewportWidth);
    controller.openRightbar(viewportWidth >= 640, viewportWidth < 768);
    const savedBefore = store.getSnapshot().layoutInfo.rightbar;

    controller.setRightbarFocus({ collapseSidebar: true, minWidthRatio: 0.7 });
    const info = store.getSnapshot().layoutInfo;
    expect(isRightbarFocusActive(info)).toBe(false);
    expect(resolveEffectiveRightbarWidth(info)).toBe(savedBefore);
    expect(resolveEffectiveSidebarCollapsed(info)).toBe(true);

    // Narrow manual toggle still toggles narrowExpanded normally.
    controller.toggleSidebar();
    expect(store.getSnapshot().layoutInfo.narrowExpanded).toBe(true);
    expect(resolveEffectiveSidebarCollapsed(store.getSnapshot().layoutInfo)).toBe(false);
  });
});
