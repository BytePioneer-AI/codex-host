// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Menu } from "../src/Menu.tsx";
import { MenuSurface } from "../src/MenuSurface.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function extractKeyframesBody(cssText: string, name: string): string {
  const marker = `@keyframes ${name}`;
  const start = cssText.indexOf(marker);
  if (start === -1) return "";
  const openBrace = cssText.indexOf("{", start);
  if (openBrace === -1) return "";
  let depth = 0;
  for (let i = openBrace; i < cssText.length; i += 1) {
    if (cssText[i] === "{") depth += 1;
    else if (cssText[i] === "}") {
      depth -= 1;
      if (depth === 0) return cssText.slice(openBrace + 1, i);
    }
  }
  return "";
}

describe("MenuSurface", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
    vi.restoreAllMocks();
  });

  it("renders a dedicated aria-hidden material layer and macOS backing for translucent surfaces", async () => {
    await act(async () => {
      root.render(
        createElement(
          MenuSurface,
          {
            animateSide: "bottom",
            animateAlign: "end",
            role: "dialog",
            "aria-label": "Sample popover",
          },
          createElement("div", { "data-testid": "body" }, "Popover body"),
        ),
      );
    });

    const surface = host.querySelector<HTMLElement>('[role="dialog"]');
    expect(surface).not.toBeNull();
    expect(surface?.getAttribute("data-menu-material")).toBe("translucent");
    expect(surface?.getAttribute("data-animate-side")).toBe("bottom");
    expect(surface?.getAttribute("data-animate-align")).toBe("end");
    expect(surface?.getAttribute("data-leaving")).toBeNull();
    expect(surface?.hasAttribute("inert")).toBe(false);

    const material = surface?.firstElementChild as HTMLElement | null;
    expect(material?.getAttribute("aria-hidden")).toBe("true");
    expect(surface?.querySelector('[data-testid="body"]')?.textContent).toBe("Popover body");

    const backing = document.body.querySelector<HTMLElement>("[data-menu-backing]");
    expect(backing).not.toBeNull();
    expect(backing?.getAttribute("aria-hidden")).toBe("true");
    expect(backing?.style.getPropertyValue("--dsh-menu-anchor")).toBe(
      surface?.style.getPropertyValue("--dsh-menu-anchor"),
    );
  });

  it("suppresses enter animation while hidden for measurement and marks leaving surfaces inert without backing", async () => {
    await act(async () => {
      root.render(
        createElement(
          MenuSurface,
          {
            animateSide: "top",
            style: { visibility: "hidden", left: 0, top: 0 },
            role: "menu",
          },
          createElement("div", null, "Measuring"),
        ),
      );
    });

    const surface = host.querySelector<HTMLElement>('[role="menu"]');
    expect(surface?.getAttribute("data-animate-side")).toBeNull();

    await act(async () => {
      root.render(
        createElement(
          MenuSurface,
          {
            animateSide: "top",
            leaving: true,
            role: "menu",
          },
          createElement("div", null, "Leaving"),
        ),
      );
    });

    expect(surface?.getAttribute("data-leaving")).toBe("true");
    expect(surface?.hasAttribute("inert")).toBe(true);
    expect(document.body.querySelector("[data-menu-backing]")).toBeNull();
  });

  it("omits the macOS backing and anchor variable for solid surfaces", async () => {
    await act(async () => {
      root.render(
        createElement(
          MenuSurface,
          {
            material: "solid",
            animateSide: "bottom",
            role: "listbox",
          },
          createElement("div", null, "Solid content"),
        ),
      );
    });

    const surface = host.querySelector<HTMLElement>('[role="listbox"]');
    expect(surface?.getAttribute("data-menu-material")).toBe("solid");
    expect(surface?.style.getPropertyValue("--dsh-menu-anchor")).toBe("");
    expect(document.body.querySelector("[data-menu-backing]")).toBeNull();
  });

  it("keeps opacity off parent surface enter/exit keyframes so child backdrop-filter stays active", () => {
    const surfaceCss = readFileSync(
      resolve(import.meta.dirname, "../src/MenuSurface.module.css"),
      "utf8",
    );
    const menuCss = readFileSync(resolve(import.meta.dirname, "../src/Menu.module.css"), "utf8");

    // Parent container keyframes must never animate opacity (which establishes a Backdrop Root).
    for (const [css, keyframe] of [
      [surfaceCss, "menuSurfaceEnter"],
      [surfaceCss, "menuSurfaceExit"],
      [menuCss, "menu-enter"],
      [menuCss, "menu-enter-fade"],
      [menuCss, "menu-exit"],
    ] as const) {
      const body = extractKeyframesBody(css, keyframe);
      expect(body, `expected @keyframes ${keyframe}`).not.toBe("");
      expect(body, `@keyframes ${keyframe} must not animate opacity`).not.toMatch(/\bopacity\s*:/);
    }

    // Direct child fade keyframes own opacity transitions for `.material` and content.
    for (const [css, keyframe] of [
      [surfaceCss, "menuSurfaceFadeIn"],
      [surfaceCss, "menuSurfaceFadeOut"],
      [menuCss, "menu-fade-in"],
      [menuCss, "menu-fade-out"],
    ] as const) {
      const body = extractKeyframesBody(css, keyframe);
      expect(body, `expected @keyframes ${keyframe}`).toMatch(/\bopacity\s*:\s*0/);
    }
  });

  it("transitions Menu cleanly from placed enter state to inert leaving state on close", async () => {
    // Enable CSS exit retention in jsdom (usePresenceExit skips exit when matchMedia is absent).
    vi.stubGlobal(
      "matchMedia",
      vi.fn().mockReturnValue({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }),
    );

    const onClose = vi.fn();
    const renderMenu = (open: boolean) =>
      createElement(Menu, {
        open,
        onClose,
        items: [{ id: "rename", label: "Rename" }],
        anchor: createElement("button", { type: "button" }, "More"),
      });

    await act(async () => {
      root.render(renderMenu(true));
    });

    const list = host.querySelector<HTMLElement>('[role="menu"]');
    expect(list).not.toBeNull();
    expect(list?.getAttribute("data-menu-material")).toBe("translucent");
    expect(list?.getAttribute("data-placed")).toBe("true");
    expect(list?.getAttribute("data-leaving")).toBeNull();

    await act(async () => {
      root.render(renderMenu(false));
    });

    expect(list?.getAttribute("data-leaving")).toBe("true");
    expect(list?.hasAttribute("inert")).toBe(true);
  });
});
