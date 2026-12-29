// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createRendererSettingsPageRegistry,
  type RendererSettingsPageDefinition,
} from "../../src/settings/core.js";
import { rendererSettingsMessages } from "../../src/settings/localization.js";
import { mountRendererSettingsShell } from "../../src/settings/shell.js";

function createTestPage(
  id: string,
  mount: RendererSettingsPageDefinition["mount"] = () => undefined,
): RendererSettingsPageDefinition {
  return {
    id,
    label: id,
    icon: "connections",
    mount,
  };
}

describe("Renderer settings centered modal shell", () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
    document.head.innerHTML = "";
  });

  it("opens as an accessible modal dialog independent of Codex sidebar DOM and closes via close button, backdrop, or Escape", async () => {
    vi.useFakeTimers();
    const sidebar = document.createElement("aside");
    sidebar.setAttribute("data-app-shell-left-panel-appearance", "default");
    const opener = document.createElement("button");
    opener.type = "button";
    document.body.append(sidebar, opener);

    const onOpenChange = vi.fn();
    const messages = rendererSettingsMessages("zh-CN");
    const shell = mountRendererSettingsShell(
      createRendererSettingsPageRegistry([
        createTestPage("connections"),
        createTestPage("accounts"),
      ]),
      document,
      messages,
      { onOpenChange },
    );

    try {
      expect(shell.open).toBe(false);
      expect(shell.openSettings(opener)).toBe(true);
      expect(shell.open).toBe(true);
      expect(onOpenChange).toHaveBeenLastCalledWith(true);

      const shadow = shell.root.shadowRoot!;
      const dialog = shadow.querySelector<HTMLElement>('.settings-frame[role="dialog"]');
      expect(dialog).not.toBeNull();
      expect(dialog?.getAttribute("aria-modal")).toBe("true");
      const titleId = dialog?.getAttribute("aria-labelledby");
      expect(titleId).toBeTruthy();
      expect(shadow.getElementById(titleId!)?.textContent).toBe("CodexHost·设置");

      // Opening the modal does not mutate Codex sidebar attributes or bind rail geometry CSS vars.
      expect(sidebar.hasAttribute("data-codexhost-settings-open")).toBe(false);
      expect(shell.surface.style.getPropertyValue("--codexhost-settings-rail-right")).toBe("");
      expect(shell.surface.style.getPropertyValue("--codexhost-settings-rail-top")).toBe("");

      // Clicking inside the dialog frame does not dismiss the modal.
      dialog!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      dialog!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      expect(shell.open).toBe(true);

      // Dragging from inside the dialog and releasing on the backdrop does not dismiss the modal.
      dialog!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, composed: true }));
      shell.surface.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      expect(shell.open).toBe(true);

      // Clicking directly on the backdrop dismisses the modal and restores focus to opener.
      shell.surface.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, composed: true }));
      shell.surface.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      expect(shell.open).toBe(false);
      expect(onOpenChange).toHaveBeenLastCalledWith(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(document.activeElement).toBe(opener);

      // Reopen and close via the header close button.
      expect(shell.openSettings(opener)).toBe(true);
      const closeButton = shadow.querySelector<HTMLButtonElement>(".settings-icon-button");
      expect(closeButton?.getAttribute("aria-label")).toBe(messages.close);
      closeButton!.click();
      expect(shell.open).toBe(false);

      // Reopen and close via Escape (ignoring IME composition).
      expect(shell.openSettings(opener)).toBe(true);
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", cancelable: true, isComposing: true }),
      );
      expect(shell.open).toBe(true);

      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
      expect(shell.open).toBe(false);
    } finally {
      shell.dispose();
    }
  });

  it("keeps the outer modal open when Escape or backdrop clicks target an open nested dialog or menu", () => {
    let pageContent: HTMLElement | null = null;
    const shell = mountRendererSettingsShell(
      createRendererSettingsPageRegistry([
        createTestPage("connections", ({ content }) => {
          pageContent = content;
          return undefined;
        }),
      ]),
      document,
      rendererSettingsMessages("en"),
    );

    try {
      expect(shell.openSettings()).toBe(true);
      expect(pageContent).not.toBeNull();

      // 1. Nested <dialog open> protects Escape and backdrop clicks until dismissed.
      const nestedDialog = document.createElement("dialog");
      nestedDialog.setAttribute("open", "");
      pageContent!.append(nestedDialog);

      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
      expect(shell.open).toBe(true);
      shell.surface.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      expect(shell.open).toBe(true);

      nestedDialog.removeAttribute("open");
      nestedDialog.remove();

      // 2. Nested [role="menu"] protects Escape and pointerdown-dismissed backdrop clicks.
      const menu = document.createElement("div");
      menu.setAttribute("role", "menu");
      pageContent!.append(menu);

      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
      expect(shell.open).toBe(true);

      // Simulate a menu closing on document pointerdown/mousedown right before the backdrop click fires.
      const closeMenuOnOutsideDown = () => {
        menu.remove();
      };
      document.addEventListener("mousedown", closeMenuOnOutsideDown, { once: true });
      shell.surface.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, composed: true }));
      expect(menu.isConnected).toBe(false);
      shell.surface.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      expect(shell.open).toBe(true);

      // 3. Nested [data-menu-popup] also defers Escape.
      const popup = document.createElement("div");
      popup.setAttribute("data-menu-popup", "");
      pageContent!.append(popup);

      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
      expect(shell.open).toBe(true);

      popup.remove();

      // 4. ShadowRoot-mounted settings-select popover also defers Escape until dismissed.
      const selectPopover = document.createElement("div");
      selectPopover.className = "settings-select__popover";
      shell.root.shadowRoot!.append(selectPopover);

      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
      expect(shell.open).toBe(true);

      selectPopover.remove();

      // Once all nested overlays are closed, Escape closes the outer settings modal.
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
      expect(shell.open).toBe(false);
    } finally {
      shell.dispose();
    }
  });

  it("redirects legacy sponsor deep-links to the About page without error", () => {
    let shell!: ReturnType<typeof mountRendererSettingsShell>;
    const scrollIntoView = vi.fn(() => {
      expect(shell.surface.hidden).toBe(false);
    });
    shell = mountRendererSettingsShell(
      createRendererSettingsPageRegistry([
        createTestPage("connections"),
        createTestPage("about", ({ content }) => {
          const section = document.createElement("section");
          section.dataset.aboutSponsorSection = "true";
          section.scrollIntoView = scrollIntoView;
          content.append(section);
          return undefined;
        }),
      ]),
      document,
      rendererSettingsMessages("zh-CN"),
    );

    try {
      expect(shell.openSettings(undefined, "sponsor")).toBe(true);
      expect(shell.activePageId).toBe("about");
      expect(scrollIntoView).toHaveBeenCalledTimes(1);

      expect(shell.navigateToPage("connections")).toBe(true);
      expect(shell.activePageId).toBe("connections");
      expect(shell.navigateToPage("sponsor")).toBe(true);
      expect(shell.activePageId).toBe("about");
      expect(scrollIntoView).toHaveBeenCalledTimes(2);
    } finally {
      shell.dispose();
    }
  });
});
