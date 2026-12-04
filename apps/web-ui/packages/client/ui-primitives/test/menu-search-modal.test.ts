// @vitest-environment jsdom

import { act, createElement, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Menu } from "../src/Menu.tsx";
import { closeTopModal, modalSelector, useModalLayer } from "../src/useModalLayer.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("searchable Menu modal-layer and submenu regressions", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
  });

  it("keeps Tab inside a searchable Menu inside a Modal and blocks closeTopModal behind an empty searchable Menu", () => {
    const onCloseModal = vi.fn();
    function Harness() {
      const dialogRef = useRef<HTMLDivElement>(null);
      const [query, setQuery] = useState("abc");
      const [menuOpen, setMenuOpen] = useState(true);
      useModalLayer(dialogRef, true, onCloseModal);
      return createElement(
        "div",
        { ref: dialogRef, role: "dialog", "aria-modal": "true" },
        createElement("button", { type: "button", id: "modal-btn" }, "Modal action"),
        createElement(Menu, {
          open: menuOpen,
          anchor: createElement("button", { type: "button" }, "Open"),
          items: [],
          search: {
            label: "Search",
            value: query,
            onChange: setQuery,
            clearLabel: "Clear",
            emptyMessage: "No results",
          },
          onClose: () => setMenuOpen(false),
          portal: true,
          getAnchorRect: () =>
            ({
              left: 20,
              top: 20,
              right: 120,
              bottom: 50,
              width: 100,
              height: 30,
              x: 20,
              y: 20,
              toJSON: () => ({}),
            }) as DOMRect,
        }),
      );
    }

    act(() => {
      root.render(createElement(Harness));
    });

    const popup = document.querySelector("[data-menu-popup]");
    expect(popup).not.toBeNull();
    expect(popup?.matches(modalSelector)).toBe(true);

    // An open searchable menu (even with 0 items and no footer) sits in front of the modal.
    closeTopModal(document);
    expect(onCloseModal).not.toHaveBeenCalled();

    // Pressing Tab from the searchbox when clear button is present must not be trapped by useModalLayer.
    const searchInput = document.querySelector<HTMLInputElement>('input[role="searchbox"]');
    expect(searchInput).not.toBeNull();
    searchInput!.focus();
    const tabEvent = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      searchInput!.dispatchEvent(tabEvent);
    });
    expect(tabEvent.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(searchInput);
  });

  it("collapses an open submenu when hovering or focusing another top-level item in a searchable Menu", () => {
    function Harness() {
      const [query, setQuery] = useState("");
      return createElement(Menu, {
        open: true,
        anchor: createElement("button", { type: "button" }, "Trigger"),
        items: [
          {
            id: "parent",
            label: "Parent",
            submenu: [{ id: "child", label: "Child" }],
          },
          { id: "sibling", label: "Sibling" },
        ],
        search: {
          label: "Search",
          value: query,
          onChange: setQuery,
        },
        onClose: () => {},
      });
    }

    act(() => {
      root.render(createElement(Harness));
    });

    const parentBtn = [
      ...document.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'),
    ].find((btn) => btn.textContent?.includes("Parent"));
    const siblingBtn = [
      ...document.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'),
    ].find((btn) => btn.textContent?.includes("Sibling"));
    expect(parentBtn).toBeDefined();
    expect(siblingBtn).toBeDefined();

    // Open the submenu via focus on the parent menuitem.
    act(() => {
      parentBtn!.focus();
    });
    expect(document.body.textContent).toContain("Child");

    // Focusing another top-level menuitem inside searchRowsRef must collapse the submenu.
    act(() => {
      siblingBtn!.focus();
    });
    expect(document.body.textContent).not.toContain("Child");
  });
});
