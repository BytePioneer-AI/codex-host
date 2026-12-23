// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
  isMainPanelDismissibleByEscape,
  shouldDismissMainPanelOnEscape,
} from "../src/client/panel-escape.ts";
import type { MainPanelId } from "../src/client/service.ts";

const ROLES_PANEL = "codexhost-roles" as MainPanelId;
const PLUGINS_PANEL = "codexhost-plugins" as MainPanelId;
const IMPORT_PANEL = "codexhost-import" as MainPanelId;
const GROUP_PANEL = "codexhost-group-chat" as MainPanelId;

function esc(init: KeyboardEventInit = {}): KeyboardEvent {
  return new KeyboardEvent("keydown", { key: "Escape", cancelable: true, ...init });
}

describe("main panel Escape dismissal", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("allows Escape on standalone panels and excludes conversation and Group Chat", () => {
    expect(isMainPanelDismissibleByEscape(ROLES_PANEL)).toBe(true);
    expect(isMainPanelDismissibleByEscape(PLUGINS_PANEL)).toBe(true);
    expect(isMainPanelDismissibleByEscape(IMPORT_PANEL)).toBe(true);
    expect(isMainPanelDismissibleByEscape(null)).toBe(false);
    expect(isMainPanelDismissibleByEscape(GROUP_PANEL)).toBe(false);

    expect(
      shouldDismissMainPanelOnEscape(esc(), {
        activePanelId: ROLES_PANEL,
        doc: document,
      }),
    ).toBe(true);
    expect(
      shouldDismissMainPanelOnEscape(esc(), {
        activePanelId: GROUP_PANEL,
        doc: document,
      }),
    ).toBe(false);
  });

  it("blocks Escape when an inner modal, drawer, menu, popover, or phone drawer is open", () => {
    expect(
      shouldDismissMainPanelOnEscape(esc(), {
        activePanelId: ROLES_PANEL,
        doc: document,
        leftDrawerOpen: true,
      }),
    ).toBe(false);

    for (const makeOverlay of [
      () => {
        const el = document.createElement("div");
        el.setAttribute("role", "dialog");
        el.setAttribute("aria-modal", "true");
        return el;
      },
      () => {
        const el = document.createElement("div");
        el.setAttribute("role", "dialog");
        el.setAttribute("data-menu-popup", "");
        return el;
      },
      () => {
        const el = document.createElement("div");
        el.setAttribute("role", "menu");
        return el;
      },
      () => {
        const el = document.createElement("dialog");
        el.setAttribute("open", "");
        return el;
      },
    ]) {
      const overlay = makeOverlay();
      document.body.append(overlay);
      expect(
        shouldDismissMainPanelOnEscape(esc(), {
          activePanelId: ROLES_PANEL,
          doc: document,
        }),
      ).toBe(false);
      overlay.remove();
    }

    // Hidden / closed drawers (like an inactive phone drawer) must not block Escape.
    const hiddenDrawer = document.createElement("div");
    hiddenDrawer.setAttribute("role", "dialog");
    hiddenDrawer.setAttribute("aria-hidden", "true");
    document.body.append(hiddenDrawer);
    expect(
      shouldDismissMainPanelOnEscape(esc(), {
        activePanelId: ROLES_PANEL,
        doc: document,
      }),
    ).toBe(true);
  });

  it("blocks Escape when focus is in an editable control, composing, modified, or already prevented", () => {
    for (const tag of ["input", "textarea", "select"] as const) {
      const control = document.createElement(tag);
      document.body.append(control);
      control.focus();
      expect(
        shouldDismissMainPanelOnEscape(esc(), {
          activePanelId: PLUGINS_PANEL,
          doc: document,
        }),
      ).toBe(false);
      control.blur();
      control.remove();
    }

    const prevented = esc();
    prevented.preventDefault();
    expect(
      shouldDismissMainPanelOnEscape(prevented, {
        activePanelId: IMPORT_PANEL,
        doc: document,
      }),
    ).toBe(false);
    expect(
      shouldDismissMainPanelOnEscape(esc({ shiftKey: true }), {
        activePanelId: IMPORT_PANEL,
        doc: document,
      }),
    ).toBe(false);
    expect(
      shouldDismissMainPanelOnEscape(esc(), {
        activePanelId: IMPORT_PANEL,
        doc: document,
        composing: true,
      }),
    ).toBe(false);
  });
});
