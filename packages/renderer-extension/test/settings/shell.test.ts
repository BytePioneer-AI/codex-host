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

  it("manages horizontal top-tab scrolling, active-tab visibility, and vertical sidebar reset", async () => {
    const pages = [
      "connections",
      "desktop-extensions",
      "mobile-web",
      "remote-connections",
      "accounts",
      "delegation",
      "updates",
    ].map((id) => createTestPage(id));
    const messages = rendererSettingsMessages("zh-CN");
    const shell = mountRendererSettingsShell(
      createRendererSettingsPageRegistry(pages),
      document,
      messages,
    );

    try {
      expect(shell.openSettings()).toBe(true);
      const shadow = shell.root.shadowRoot;
      if (!shadow) throw new Error("Expected shadow root");
      const strip = shadow.querySelector<HTMLElement>(".settings-nav-strip");
      const nav = shadow.querySelector<HTMLElement>(".settings-nav");
      const prev = shadow.querySelector<HTMLButtonElement>(".settings-nav-scroll--prev");
      const next = shadow.querySelector<HTMLButtonElement>(".settings-nav-scroll--next");
      if (!strip || !nav || !prev || !next) throw new Error("Expected nav strip elements");
      expect(prev.getAttribute("aria-label")).toBe(messages.scrollSectionsLeft);
      expect(next.getAttribute("aria-label")).toBe(messages.scrollSectionsRight);

      // Simulate narrow horizontal top-tab strip with overflow.
      nav.style.flexDirection = "row";
      Object.defineProperty(nav, "clientWidth", { configurable: true, value: 320 });
      Object.defineProperty(nav, "scrollWidth", { configurable: true, value: 880 });
      nav.scrollLeft = 0;

      window.dispatchEvent(new Event("resize"));
      expect(strip.dataset.navOverflow).toBe("true");
      expect(strip.dataset.canScrollLeft).toBe("false");
      expect(strip.dataset.canScrollRight).toBe("true");
      expect(prev.disabled).toBe(true);
      expect(next.disabled).toBe(false);

      // Next scroll button advances the strip horizontally and unlocks the previous button.
      next.click();
      expect(nav.scrollLeft).toBeGreaterThan(0);
      expect(strip.dataset.canScrollLeft).toBe("true");
      expect(prev.disabled).toBe(false);

      // Vertical mouse-wheel scrolls the top tab strip horizontally while overflowing.
      const beforeWheel = nav.scrollLeft;
      const wheelEvent = new WheelEvent("wheel", { deltaY: 120, cancelable: true });
      nav.dispatchEvent(wheelEvent);
      expect(wheelEvent.defaultPrevented).toBe(true);
      expect(nav.scrollLeft).toBe(beforeWheel + 120);

      // Navigating to an off-screen tab scrolls that tab into view inside the nav container.
      const updatesButton = shadow.querySelector<HTMLButtonElement>(
        'button[data-page-id="updates"]',
      );
      if (!updatesButton) throw new Error("Expected updates nav button");
      Object.defineProperty(updatesButton, "offsetLeft", { configurable: true, value: 740 });
      Object.defineProperty(updatesButton, "offsetWidth", { configurable: true, value: 96 });
      nav.scrollLeft = 0;
      expect(shell.navigateToPage("updates")).toBe(true);
      expect(nav.scrollLeft).toBeGreaterThanOrEqual(740 + 96 - 320);

      // Switching back to wide vertical sidebar clears horizontal overflow state and scroll offset.
      nav.style.flexDirection = "column";
      window.dispatchEvent(new Event("resize"));
      expect(strip.dataset.navOverflow).toBe("false");
      expect(strip.dataset.canScrollLeft).toBe("false");
      expect(strip.dataset.canScrollRight).toBe("false");
      expect(prev.disabled).toBe(true);
      expect(next.disabled).toBe(true);
      expect(nav.scrollLeft).toBe(0);
    } finally {
      shell.dispose();
    }
  });

  it("traps Tab and Shift+Tab focus inside the open modal unless a nested overlay is open", () => {
    const outsideButton = document.createElement("button");
    outsideButton.type = "button";
    document.body.append(outsideButton);

    let pageAction: HTMLButtonElement | null = null;
    let pageContent: HTMLElement | null = null;
    const shell = mountRendererSettingsShell(
      createRendererSettingsPageRegistry([
        createTestPage("connections", ({ content }) => {
          pageContent = content;
          pageAction = document.createElement("button");
          pageAction.type = "button";
          pageAction.textContent = "Refresh";
          content.append(pageAction);
          return undefined;
        }),
      ]),
      document,
      rendererSettingsMessages("en"),
    );

    try {
      expect(shell.openSettings(outsideButton)).toBe(true);
      const shadow = shell.root.shadowRoot;
      if (!shadow) throw new Error("Expected shadow root");
      const closeButton = shadow.querySelector<HTMLButtonElement>(".settings-icon-button");
      const action = pageAction as HTMLButtonElement | null;
      const content = pageContent as HTMLElement | null;
      if (!closeButton || !action || !content) throw new Error("Expected modal controls");

      // Forward Tab on the last tabbable element wraps back to the first control (close button).
      action.focus();
      const forwardWrap = new KeyboardEvent("keydown", { key: "Tab", cancelable: true });
      document.dispatchEvent(forwardWrap);
      expect(forwardWrap.defaultPrevented).toBe(true);
      expect(shadow.activeElement).toBe(closeButton);

      // Backward Shift+Tab on the first control wraps around to the last control inside the modal.
      const backwardWrap = new KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey: true,
        cancelable: true,
      });
      document.dispatchEvent(backwardWrap);
      expect(backwardWrap.defaultPrevented).toBe(true);
      expect(shadow.activeElement).toBe(action);

      // If focus escapes outside the modal, Tab brings it back inside.
      outsideButton.focus();
      const reclaim = new KeyboardEvent("keydown", { key: "Tab", cancelable: true });
      document.dispatchEvent(reclaim);
      expect(reclaim.defaultPrevented).toBe(true);
      expect(shadow.activeElement).toBe(closeButton);

      // When a nested dialog is open, the outer modal defers Tab handling to the nested overlay.
      const nestedDialog = document.createElement("dialog");
      nestedDialog.setAttribute("open", "");
      content.append(nestedDialog);
      action.focus();
      const deferredTab = new KeyboardEvent("keydown", { key: "Tab", cancelable: true });
      document.dispatchEvent(deferredTab);
      expect(deferredTab.defaultPrevented).toBe(false);
    } finally {
      shell.dispose();
    }
  });

  it("skips closed details bodies, disabled fieldsets, and wraps forward Tab from non-tabbable trailing controls", () => {
    let summary: HTMLElement | null = null;
    const shell = mountRendererSettingsShell(
      createRendererSettingsPageRegistry([
        createTestPage("connections", ({ content }) => {
          const details = document.createElement("details");
          summary = document.createElement("summary");
          summary.textContent = "Advanced";
          const hiddenInput = document.createElement("input");
          hiddenInput.type = "text";
          details.append(summary, hiddenInput);

          const fieldset = document.createElement("fieldset");
          fieldset.disabled = true;
          const fieldsetButton = document.createElement("button");
          fieldsetButton.type = "button";
          fieldsetButton.textContent = "Disabled inside fieldset";
          fieldset.append(fieldsetButton);

          content.append(details, fieldset);
          return undefined;
        }),
        createTestPage("empty"),
      ]),
      document,
      rendererSettingsMessages("en"),
    );

    try {
      expect(shell.openSettings()).toBe(true);
      const shadow = shell.root.shadowRoot;
      if (!shadow) throw new Error("Expected shadow root");
      const closeButton = shadow.querySelector<HTMLButtonElement>(".settings-icon-button");
      const navScrollNext = shadow.querySelector<HTMLButtonElement>(".settings-nav-scroll--next");
      const summaryEl = summary as HTMLElement | null;
      if (!closeButton || !navScrollNext || !summaryEl) {
        throw new Error("Expected summary and nav scroll controls");
      }

      // Closed <details> body and <fieldset disabled> controls are skipped so <summary> is last.
      summaryEl.focus();
      const wrapFromSummary = new KeyboardEvent("keydown", { key: "Tab", cancelable: true });
      document.dispatchEvent(wrapFromSummary);
      expect(wrapFromSummary.defaultPrevented).toBe(true);
      expect(shadow.activeElement).toBe(closeButton);

      closeButton.focus();
      const wrapToSummary = new KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey: true,
        cancelable: true,
      });
      document.dispatchEvent(wrapToSummary);
      expect(wrapToSummary.defaultPrevented).toBe(true);
      expect(shadow.activeElement).toBe(summaryEl);

      // Focusing a tabindex="-1" trailing scroll button when the active page has no tabbables still wraps Tab.
      expect(shell.navigateToPage("empty")).toBe(true);
      navScrollNext.disabled = false;
      navScrollNext.focus();
      const wrapFromScrollNext = new KeyboardEvent("keydown", { key: "Tab", cancelable: true });
      document.dispatchEvent(wrapFromScrollNext);
      expect(wrapFromScrollNext.defaultPrevented).toBe(true);
      expect(shadow.activeElement).toBe(closeButton);
    } finally {
      shell.dispose();
    }
  });
});
