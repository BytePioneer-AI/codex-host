// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import type { MainPanelId } from "@deepseek-ai/dsh-client-ui-layout/client";
import {
  createNavigationVisibilityStore,
  ENTRY_ORDER_STORAGE_KEY,
  HIDDEN_ENTRIES_STORAGE_KEY,
  orderedNavigation,
} from "../src/client/NavigationVisibility.tsx";

afterEach(() => localStorage.clear());

it("mixes actions with panels and appends new registrations without restoring missing ones", () => {
  const panels = ["import", "new"].map((id, order) => ({
    id: id as MainPanelId,
    label: id,
    order,
  }));
  const actions = [{ id: "plugins", label: "Plugins", order: 0 }];
  const ids = (order: string[]) =>
    orderedNavigation(panels, actions, order).map((entry) => entry.id);
  expect(ids([])).toEqual(["import", "new", "plugins"]);
  expect(ids(["removed", "plugins", "import"])).toEqual(["plugins", "import", "new"]);
});

it("keeps existing visibility preferences independent of saved order and resets both", () => {
  localStorage.setItem(HIDDEN_ENTRIES_STORAGE_KEY, '["import"]');
  const first = createNavigationVisibilityStore();
  first.setOrder(["plugins", "import"]);
  const second = createNavigationVisibilityStore();
  expect(second.store.getSnapshot().has("import")).toBe(true);
  second.toggle("import");
  expect(second.order.getSnapshot()).toEqual(["plugins", "import"]);
  second.toggle("plugins");
  second.reset();
  first.syncFromStorage(ENTRY_ORDER_STORAGE_KEY);
  first.syncFromStorage(HIDDEN_ENTRIES_STORAGE_KEY);
  expect(first.order.getSnapshot()).toEqual([]);
  expect(first.store.getSnapshot().size).toBe(0);
});
