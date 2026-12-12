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

  it("exposes menuitemcheckbox role and aria-checked for checkable items while keeping command items as menuitem and supporting keyboard navigation", () => {
    const onSelect = vi.fn();
    function Harness() {
      const [selectedIds, setSelectedIds] = useState<string[]>(["alice"]);
      return createElement(Menu, {
        open: true,
        anchor: createElement("button", { type: "button" }, "Filter"),
        items: [
          { id: "all", label: "All messages" },
          { type: "separator", id: "sep" },
          { id: "alice", label: "Alice", role: "menuitemcheckbox" },
          { id: "bob", label: "Bob", role: "menuitemcheckbox" },
        ],
        selectedIds: selectedIds.length === 0 ? ["all"] : selectedIds,
        onSelect: (id) => {
          onSelect(id);
          if (id === "all") {
            setSelectedIds([]);
          } else {
            setSelectedIds((prev) =>
              prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
            );
          }
        },
        onClose: () => {},
      });
    }

    act(() => {
      root.render(createElement(Harness));
    });

    const buttons = [
      ...document.querySelectorAll<HTMLButtonElement>(
        'button[role="menuitem"], button[role="menuitemcheckbox"]',
      ),
    ];
    expect(buttons.map((b) => b.textContent)).toEqual(["All messages", "Alice", "Bob"]);
    expect(buttons[0]?.getAttribute("role")).toBe("menuitem");
    expect(buttons[0]?.hasAttribute("aria-checked")).toBe(false);
    expect(buttons[1]?.getAttribute("role")).toBe("menuitemcheckbox");
    expect(buttons[1]?.getAttribute("aria-checked")).toBe("true");
    expect(buttons[2]?.getAttribute("role")).toBe("menuitemcheckbox");
    expect(buttons[2]?.getAttribute("aria-checked")).toBe("false");

    // ArrowDown walks from command item into menuitemcheckbox items, and Tab toggles the focused checkbox.
    buttons[0]!.focus();
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement).toBe(buttons[1]);
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement).toBe(buttons[2]);
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }),
      );
    });
    expect(onSelect).toHaveBeenCalledWith("bob");
    expect(buttons[2]?.getAttribute("aria-checked")).toBe("true");
  });
});
