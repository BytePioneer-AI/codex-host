// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { hasOpenOverlay } from "../src/client/desktop-surfaces/open-overlay.ts";

afterEach(() => {
  document.body.replaceChildren();
});

function mount(html: string): void {
  document.body.innerHTML = html;
}

describe("hasOpenOverlay", () => {
  it.each([
    ["no overlay", "<div>content</div>", false],
    // The Codex Desktop model picker keeps closed `role="menu"` popovers in document.body.
    [
      "closed popover menus",
      '<div role="menu" popover="manual"></div><div role="menu" popover="manual"></div>',
      false,
    ],
    ["menu inside a hidden container", '<div hidden><div role="menu"></div></div>', false],
    ["menu with display none", '<div role="menu" style="display: none"></div>', false],
    ["closed dialog element", "<dialog></dialog>", false],
    ["visible menu", '<div role="menu"></div>', true],
    ["visible modal dialog", '<div role="dialog" aria-modal="true"></div>', true],
    ["visible menu popup", "<div data-menu-popup></div>", true],
    ["open dialog element", "<dialog open></dialog>", true],
  ])("%s", (_name, html, expected) => {
    mount(html);
    expect(hasOpenOverlay(document)).toBe(expected);
  });

  it("checks every root, including overlays inside a shadow root", () => {
    mount('<div role="menu" popover="manual"></div><div id="host"></div>');
    const shadow = document.getElementById("host")!.attachShadow({ mode: "open" });
    expect(hasOpenOverlay(shadow, document)).toBe(false);
    shadow.innerHTML = '<div role="dialog" aria-modal="true"></div>';
    expect(hasOpenOverlay(shadow, document)).toBe(true);
  });

  it.each([
    ["sidebar groups menu", "data-codexhost-sidebar-portal-host", '<div role="menu"></div>'],
    [
      "release announcement",
      "data-codexhost-release-announcement-dialog",
      "<dialog open></dialog>",
    ],
  ])("finds an open %s in a sibling shadow root on document.body", (_name, attribute, html) => {
    const host = document.createElement("div");
    host.setAttribute(attribute, "");
    const shadow = host.attachShadow({ mode: "open" });
    document.body.append(host);
    expect(hasOpenOverlay(document)).toBe(false);
    shadow.innerHTML = html;
    expect(hasOpenOverlay(document)).toBe(true);
  });
});
