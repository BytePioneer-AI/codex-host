// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installKeyboard } from "../../shortcuts/src/client/dom.ts";
import { ShortcutRegistry } from "../../shortcuts/src/client/registry.ts";
import type { ShortcutCommandId } from "../../shortcuts/src/protocol.ts";

function pressSettingsShortcut(): void {
  window.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: ",",
      code: "Comma",
      metaKey: true,
      altKey: true,
      bubbles: true,
      cancelable: true,
    }),
  );
}

describe("shortcut modal visibility", () => {
  let run: ReturnType<typeof vi.fn>;
  let uninstall: (() => void) | undefined;

  beforeEach(() => {
    run = vi.fn();
    const registry = new ShortcutRegistry("web", "macos");
    registry.register({
      id: "settings.open" as ShortcutCommandId,
      label: () => "Open Settings",
      aliases: [],
      defaults: {
        "web:macos": { code: "Comma", modifiers: ["primary", "alt"] },
      },
      regions: ["page"],
      modals: [],
      resolve: () => ({ status: "handled", run }),
    });
    uninstall = installKeyboard(window, registry);
  });

  afterEach(() => {
    uninstall?.();
    document.body.innerHTML = "";
  });

  it.each(["hidden menu", "closed popover", "inert subtree"])(
    "does not let a %s block a shortcut",
    (fixture) => {
      const menu = document.createElement("div");
      menu.setAttribute("role", "menu");
      // Layout-less jsdom has no client rects, so without a stub the final
      // `checkVisibility`/rect fallback would mark every element hidden and mask a
      // missing hidden/inert/popover exclusion. Stub it to `true` so each fixture is
      // excluded by its exclusion branch alone, and the test fails if that branch is removed.
      Object.defineProperty(menu, "checkVisibility", { value: () => true });
      if (fixture === "hidden menu") menu.hidden = true;
      if (fixture === "closed popover") menu.setAttribute("popover", "manual");
      if (fixture === "inert subtree") {
        const container = document.createElement("div");
        container.setAttribute("inert", "");
        container.append(menu);
        document.body.append(container);
      } else {
        document.body.append(menu);
      }

      pressSettingsShortcut();

      expect(run).toHaveBeenCalledTimes(1);
    },
  );

  it("still blocks behind a visible menu and rechecks cached visibility at dispatch time", () => {
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    Object.defineProperty(menu, "checkVisibility", { value: () => true });
    document.body.append(menu);

    pressSettingsShortcut();
    expect(run).not.toHaveBeenCalled();

    menu.hidden = true;
    pressSettingsShortcut();
    expect(run).toHaveBeenCalledTimes(1);
  });
});
