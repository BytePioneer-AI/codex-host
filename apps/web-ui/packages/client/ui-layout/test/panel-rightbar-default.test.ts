// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import { RIGHTBAR_DEFAULT_RATIO, RIGHTBAR_MIN } from "../src/client/columns.ts";
import { LayoutController, type MainPanelId } from "../src/client/service.ts";
import { createLayoutStore } from "../src/client/stores.ts";

const GROUP_PANEL = "codexhost-group-chat" as MainPanelId;
const OTHER_PANEL = "codexhost-settings" as MainPanelId;

function createHarness(viewportWidth = 1440) {
  const store = createLayoutStore().create();
  store.actions.setViewportWidth(viewportWidth);
  const panels = new Set<MainPanelId>([GROUP_PANEL, OTHER_PANEL]);
  const controller = new LayoutController(store.actions, (id) => panels.has(id), {
    getSnapshot: () => store.getSnapshot().panelInfo,
    subscribe: (listener) => store.subscribe(listener),
  });
  return { store, controller };
}

describe("panel rightbar default width policy", () => {
  it("opens a panel registered with 'min' at RIGHTBAR_MIN and isolates it from conversation width", () => {
    const { store, controller } = createHarness(1440);
    const expectedConversationDefault = Math.round(1440 * RIGHTBAR_DEFAULT_RATIO);

    const dispose = controller.registerPanelRightbarDefault(GROUP_PANEL, "min");

    // Conversation still defaults to 45% of the viewport.
    controller.openRightbar(true, false);
    expect(store.getSnapshot().layoutInfo.rightbar).toBe(expectedConversationDefault);
    expect(store.getSnapshot().layoutInfo.rightbarDefault).toBe("default");

    // Switching to Group Chat resets the active rightbar slot to its own min policy
    // before opening, so opening expands at RIGHTBAR_MIN instead of inheriting 45%.
    controller.closeRightbar();
    controller.selectPanel(GROUP_PANEL);
    expect(store.getSnapshot().layoutInfo.rightbar).toBeNull();
    expect(store.getSnapshot().layoutInfo.rightbarDefault).toBe("min");

    controller.openRightbar(true, false);
    expect(store.getSnapshot().layoutInfo.rightbar).toBe(RIGHTBAR_MIN);

    // Returning to Conversation restores its own saved width without being overwritten.
    controller.selectPanel(null);
    expect(store.getSnapshot().layoutInfo.rightbar).toBe(expectedConversationDefault);
    expect(store.getSnapshot().layoutInfo.rightbarDefault).toBe("default");

    dispose();
  });

  it("preserves user drag width within the registered panel without leaking to Conversation", () => {
    const { store, controller } = createHarness(1440);
    const expectedConversationDefault = Math.round(1440 * RIGHTBAR_DEFAULT_RATIO);

    const dispose = controller.registerPanelRightbarDefault(GROUP_PANEL, "min");

    // First expand in Group Chat starts at RIGHTBAR_MIN.
    controller.selectPanel(GROUP_PANEL);
    controller.openRightbar(true, false);
    expect(store.getSnapshot().layoutInfo.rightbar).toBe(RIGHTBAR_MIN);

    // Dragging wider persists across close/reopen inside Group Chat.
    store.actions.setRightbar(520);
    expect(store.getSnapshot().layoutInfo.rightbar).toBe(520);
    controller.closeRightbar();
    controller.openRightbar(true, false);
    expect(store.getSnapshot().layoutInfo.rightbar).toBe(520);

    // Conversation was never opened yet, so switching back still resolves to 45%.
    controller.closeRightbar();
    controller.selectPanel(null);
    expect(store.getSnapshot().layoutInfo.rightbar).toBeNull();
    controller.openRightbar(true, false);
    expect(store.getSnapshot().layoutInfo.rightbar).toBe(expectedConversationDefault);

    dispose();
  });

  it("avoids layoutInfo churn when switching between unregistered panels and guards stale disposers", () => {
    const { store, controller } = createHarness(1440);

    const beforeSwitch = store.getSnapshot().layoutInfo;
    controller.selectPanel(OTHER_PANEL);
    expect(store.getSnapshot().layoutInfo).toBe(beforeSwitch);

    const disposeFirst = controller.registerPanelRightbarDefault(GROUP_PANEL, "min");
    const disposeSecond = controller.registerPanelRightbarDefault(GROUP_PANEL, "min");

    // Disposing the superseded registration must not remove the active one.
    disposeFirst();
    controller.selectPanel(GROUP_PANEL);
    expect(store.getSnapshot().layoutInfo.rightbarDefault).toBe("min");

    // Disposing the active registration restores the default policy.
    disposeSecond();
    expect(store.getSnapshot().layoutInfo.rightbarDefault).toBe("default");
  });
});
