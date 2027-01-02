// @vitest-environment jsdom

import { act, createElement, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Menu, MenuItemButton } from "../src/Menu.tsx";
import { MenuSubmenu, resolveSubmenuPlacement } from "../src/MenuSubmenu.tsx";
import { PhoneSidebarProvider } from "../src/PhoneSidebarView.tsx";
import css from "../src/Menu.module.css";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Row({
  children,
  onSelect = () => {},
}: {
  children?: ReactNode;
  onSelect?: (() => void) | undefined;
}) {
  return createElement(MenuItemButton, { onSelect }, children);
}

describe("MenuSubmenu", () => {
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

  const renderMenu = async (children: ReactNode, onClose = vi.fn(), extra: object = {}) => {
    await act(async () => {
      root.render(
        createElement(
          Menu,
          {
            open: true,
            onClose,
            anchor: createElement("button", { type: "button" }, "Open"),
            ...extra,
          },
          children,
        ),
      );
    });
    return onClose;
  };

  const cardHidden = () => {
    const card = host.querySelector<HTMLElement>("[data-menu-submenu-card]");
    return card === null || card.getAttribute("data-menu-submenu-collapsed") !== null;
  };

  const cardElement = () => host.querySelector<HTMLElement>("[data-menu-submenu-card]");

  const primaryList = () =>
    Array.from(host.querySelectorAll<HTMLElement>('[role="menu"]')).find(
      (element) => !element.hasAttribute("data-menu-submenu-card"),
    );

  const flushFrame = () =>
    new Promise<void>((resolve) => {
      if (typeof window.requestAnimationFrame === "function") {
        window.requestAnimationFrame(() => resolve());
      } else {
        setTimeout(resolve, 0);
      }
    });

  const renderItemsMenu = async (items: unknown[], onClose = vi.fn()) => {
    await act(async () => {
      root.render(
        createElement(Menu, {
          open: true,
          onClose,
          items: items as never,
          anchor: createElement("button", { type: "button" }, "Open"),
        }),
      );
    });
    return onClose;
  };

  it("hides an empty group, flattens a single visible row, and opens a card for several", async () => {
    const Nada = () => null;
    await renderMenu(
      createElement(
        "div",
        null,
        createElement(
          MenuSubmenu,
          { label: "Empty" },
          createElement(Nada, { key: "a" }),
          createElement(Nada, { key: "b" }),
        ),
        createElement(
          MenuSubmenu,
          { label: "Single" },
          createElement(Nada, { key: "a" }),
          createElement(Row, { key: "b", onSelect: () => {} }, "Only Row"),
        ),
        createElement(
          MenuSubmenu,
          { label: "Group" },
          createElement(Row, { key: "a", onSelect: () => {} }, "First"),
          createElement(Row, { key: "b", onSelect: () => {} }, "Second"),
        ),
      ),
    );

    const labels = Array.from(host.querySelectorAll('button[role="menuitem"]'))
      .filter((button) => button.closest("[data-menu-submenu-collapsed]") === null)
      .map((button) => button.textContent);
    // Empty group contributes no parent row; single group flattens to the row.
    expect(labels).toEqual(["Only Row", "Group"]);
    const parents = host.querySelectorAll('button[aria-haspopup="menu"]');
    expect(parents.length).toBe(1);
    expect(parents[0]?.getAttribute("aria-expanded")).toBe("false");
    expect(parents[0]?.querySelector("svg")).not.toBeNull();
    // The card stays mounted but collapsed until opened.
    expect(cardHidden()).toBe(true);
  });

  it("opens the side card on hover/click, enters with ArrowRight, and leaves with ArrowLeft", async () => {
    const onSelect = vi.fn();
    const onClose = await renderMenu(
      createElement(
        MenuSubmenu,
        { label: "Open with" },
        createElement(Row, { key: "a", onSelect: () => onSelect("a") }, "Split"),
        createElement(Row, { key: "b", onSelect: () => onSelect("b") }, "Window"),
      ),
    );

    const parent = host.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
    await act(async () => {
      parent.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    const card = cardElement();
    expect(card).not.toBeNull();
    expect(cardHidden()).toBe(false);
    expect(parent.getAttribute("aria-expanded")).toBe("true");
    // Clears the old data-submenu upward alignment rule so inline top is the only top constraint.
    expect(card?.style.bottom).toBe("auto");
    // Rows inside the card are marked as submenu rows for the sliding highlight.
    expect(card?.querySelectorAll("button[data-menu-submenu-item]").length).toBe(2);

    // ArrowRight on the parent focuses the first enabled submenu row.
    await act(async () => {
      parent.focus();
    });
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement?.textContent).toBe("Split");

    // ArrowDown moves within the submenu card only.
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement?.textContent).toBe("Window");

    // ArrowLeft closes the submenu and returns focus to the parent row.
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement).toBe(parent);
    expect(parent.getAttribute("aria-expanded")).toBe("false");
    expect(cardHidden()).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("closes the submenu first on Escape, then the whole menu", async () => {
    const onClose = await renderMenu(
      createElement(
        MenuSubmenu,
        { label: "Move to" },
        createElement(Row, { key: "a" }, "Project"),
        createElement(Row, { key: "b" }, "Section"),
      ),
    );
    const parent = host.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
    await act(async () => {
      parent.click();
    });
    expect(cardHidden()).toBe(false);
    await act(async () => {
      parent.focus();
    });
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement?.textContent).toBe("Project");

    // Escape from a submenu item returns focus to the parent without reopening it.
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(cardHidden()).toBe(true);
    expect(document.activeElement).toBe(parent);
    expect(parent.getAttribute("aria-expanded")).toBe("false");
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("selecting a submenu row closes the menu through the owner and calls its action", async () => {
    const selected = vi.fn();
    await renderMenu(
      createElement(
        MenuSubmenu,
        { label: "Copy" },
        createElement(Row, { key: "a", onSelect: () => selected("link") }, "Link"),
        createElement(Row, { key: "b", onSelect: () => selected("cwd") }, "Directory"),
      ),
    );
    const parent = host.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
    await act(async () => {
      parent.click();
    });
    const entry = Array.from(
      host.querySelectorAll<HTMLButtonElement>("[data-menu-submenu-card] button[role='menuitem']"),
    ).find((button) => button.textContent === "Directory");
    await act(async () => {
      entry?.click();
    });
    expect(selected).toHaveBeenCalledWith("cwd");
  });

  it("draws an inline group hairline only while the group has visible rows", async () => {
    const Nada = () => null;
    await renderMenu(
      createElement(
        "div",
        null,
        createElement(
          MenuSubmenu,
          { inline: true, separatorBefore: true },
          createElement(Row, { key: "a" }, "Archive"),
          createElement(Row, { key: "b" }, "Delete"),
        ),
        createElement(
          MenuSubmenu,
          { inline: true, separatorBefore: true },
          createElement(Nada, { key: "c" }),
        ),
      ),
    );
    const separators = host.querySelectorAll('[role="separator"]');
    expect(separators.length).toBe(1);
    const labels = Array.from(host.querySelectorAll('button[role="menuitem"]')).map(
      (button) => button.textContent,
    );
    expect(labels).toEqual(["Archive", "Delete"]);
  });

  it("uses the inline accordion in the phone sidebar view", async () => {
    const target = document.createElement("div");
    document.body.appendChild(target);
    const onClose = vi.fn();
    await act(async () => {
      root.render(
        createElement(
          PhoneSidebarProvider,
          {
            target,
            backLabel: "Back",
            open: true,
            close: onClose,
            closeThen: onClose,
            enterView: () => () => {},
          },
          createElement(
            Menu,
            {
              open: true,
              onClose,
              phoneSidebarTitle: "Actions",
              anchor: createElement("button", { type: "button" }, "Open"),
            },
            createElement(
              MenuSubmenu,
              { label: "Copy" },
              createElement(Row, { key: "a" }, "Link"),
              createElement(Row, { key: "b" }, "Directory"),
            ),
          ),
        ),
      );
    });
    const parent = document.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
    await act(async () => {
      parent.click();
    });
    expect(parent.getAttribute("aria-expanded")).toBe("true");
    const card = document.querySelector<HTMLElement>("[data-menu-submenu-card]");
    expect(card).not.toBeNull();
    expect(card?.getAttribute("data-menu-submenu-collapsed")).toBeNull();
    expect(card?.querySelectorAll("button[data-menu-submenu-item]").length).toBe(2);
    await act(async () => {
      parent.click();
    });
    expect(parent.getAttribute("aria-expanded")).toBe("false");
    expect(card?.getAttribute("data-menu-submenu-collapsed")).not.toBeNull();
    target.remove();
  });

  it("keeps phone accordion rows mounted across collapse and reopen", async () => {
    const target = document.createElement("div");
    document.body.appendChild(target);
    const onClose = vi.fn();
    let mounts = 0;
    function StatefulRow() {
      const [captured] = useState(() => {
        mounts += 1;
        return `draft-${mounts}`;
      });
      const [failed, setFailed] = useState(false);
      return createElement(
        MenuItemButton,
        { onSelect: () => setFailed(true) },
        `${captured}:${failed ? "failed" : "idle"}`,
      );
    }
    await act(async () => {
      root.render(
        createElement(
          PhoneSidebarProvider,
          {
            target,
            backLabel: "Back",
            open: true,
            close: onClose,
            closeThen: onClose,
            enterView: () => () => {},
          },
          createElement(
            Menu,
            {
              open: true,
              onClose,
              phoneSidebarTitle: "Actions",
              anchor: createElement("button", { type: "button" }, "Open"),
            },
            createElement(
              MenuSubmenu,
              { label: "Copy" },
              createElement(StatefulRow, { key: "stateful" }),
              createElement(Row, { key: "other" }, "Other"),
            ),
          ),
        ),
      );
    });
    const parent = document.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
    const initialMounts = mounts;
    await act(async () => {
      parent.click();
    });
    const statefulButton = () =>
      Array.from(document.querySelectorAll<HTMLButtonElement>("button[role='menuitem']")).find(
        (button) => button.textContent?.startsWith("draft-"),
      );
    await act(async () => {
      statefulButton()?.click();
    });
    expect(statefulButton()?.textContent).toBe(`draft-${initialMounts}:failed`);
    await act(async () => {
      parent.click();
    });
    await act(async () => {
      parent.click();
    });
    expect(statefulButton()?.textContent).toBe(`draft-${initialMounts}:failed`);
    expect(mounts).toBe(initialMounts);
    target.remove();
  });
  it("keeps a stateful submenu row mounted across collapse and reopen", async () => {
    vi.useFakeTimers();
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockReturnValue({
      matches: false,
      media: "",
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }) as unknown as typeof window.matchMedia;
    try {
      let mounts = 0;
      let captures = 0;
      function StatefulRow() {
        const [captured] = useState(() => {
          mounts += 1;
          captures += 1;
          return `draft-${captures}`;
        });
        const attempted = useRef(false);
        const [failed, setFailed] = useState(false);
        return createElement(
          MenuItemButton,
          {
            onSelect: () => {
              if (attempted.current) return;
              attempted.current = true;
              setFailed(true);
            },
          },
          `${captured}:${failed ? "failed" : "idle"}`,
        );
      }
      await renderMenu(
        createElement(
          MenuSubmenu,
          { label: "Copy" },
          createElement(StatefulRow, { key: "stateful" }),
          createElement(Row, { key: "other" }, "Other"),
        ),
      );
      const parent = host.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
      // The initial measuring -> submenu migration happens before interaction; record it as baseline.
      const initialMounts = mounts;
      const initialCaptures = captures;
      await act(async () => {
        parent.click();
      });
      const statefulButton = () =>
        Array.from(
          host.querySelectorAll<HTMLButtonElement>(
            "[data-menu-submenu-card] button[role='menuitem']",
          ),
        ).find((button) => button.textContent?.startsWith("draft-"));
      await act(async () => {
        statefulButton()?.click();
      });
      expect(statefulButton()?.textContent).toBe(`draft-${initialCaptures}:failed`);
      expect(mounts).toBe(initialMounts);
      expect(captures).toBe(initialCaptures);

      await act(async () => {
        statefulButton()?.focus();
      });
      await act(async () => {
        document.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      await act(async () => {
        vi.advanceTimersByTime(130);
      });
      expect(cardHidden()).toBe(true);
      expect(parent.getAttribute("aria-expanded")).toBe("false");
      await act(async () => {
        parent.click();
      });
      expect(cardHidden()).toBe(false);
      expect(statefulButton()?.textContent).toBe(`draft-${initialCaptures}:failed`);
      expect(mounts).toBe(initialMounts);
      expect(captures).toBe(initialCaptures);
    } finally {
      window.matchMedia = originalMatchMedia;
      vi.useRealTimers();
    }
  });

  it("keeps data-driven submenu closed after ArrowLeft/Escape back to its parent row", async () => {
    const items = [
      { id: "plain", label: "Plain" },
      {
        id: "more",
        label: "More",
        submenu: [
          { id: "sub-a", label: "Sub A" },
          { id: "sub-b", label: "Sub B" },
        ],
      },
    ];
    const onClose = await renderItemsMenu(items);
    const parent = host.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
    await act(async () => {
      parent.focus();
    });
    expect(parent.getAttribute("aria-expanded")).toBe("true");
    expect(cardHidden()).toBe(false);

    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement?.textContent).toBe("Sub A");

    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement).toBe(parent);
    expect(parent.getAttribute("aria-expanded")).toBe("false");
    expect(cardHidden()).toBe(true);
    expect(onClose).not.toHaveBeenCalled();

    // Escape from a submenu item also stays closed on the parent, then a second Escape closes the menu.
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement?.textContent).toBe("Sub A");
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement).toBe(parent);
    expect(parent.getAttribute("aria-expanded")).toBe("false");
    expect(cardHidden()).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("reopens a collapsed component submenu and focuses its first row on ArrowRight", async () => {
    await renderMenu(
      createElement(
        MenuSubmenu,
        { label: "Open with" },
        createElement(Row, { key: "a" }, "First"),
        createElement(Row, { key: "b" }, "Second"),
      ),
    );
    const parent = host.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
    const press = async (key: string) => {
      await act(async () => {
        document.dispatchEvent(
          new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
        );
      });
    };
    await act(async () => {
      parent.focus();
    });
    await press("ArrowRight");
    expect(document.activeElement?.textContent).toBe("First");

    // ArrowLeft closes the submenu; ArrowRight must reopen it before entering.
    await press("ArrowLeft");
    expect(parent.getAttribute("aria-expanded")).toBe("false");
    expect(cardHidden()).toBe(true);
    await press("ArrowRight");
    expect(parent.getAttribute("aria-expanded")).toBe("true");
    expect(cardHidden()).toBe(false);
    expect(document.activeElement?.textContent).toBe("First");

    // Escape also returns to the parent closed; ArrowRight reopens again.
    await press("Escape");
    expect(parent.getAttribute("aria-expanded")).toBe("false");
    expect(cardHidden()).toBe(true);
    expect(document.activeElement).toBe(parent);
    await press("ArrowRight");
    expect(parent.getAttribute("aria-expanded")).toBe("true");
    expect(cardHidden()).toBe(false);
    expect(document.activeElement?.textContent).toBe("First");
  });

  it("reopens a component submenu during its exit animation on ArrowRight", async () => {
    vi.useFakeTimers();
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockReturnValue({
      matches: false,
      media: "",
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }) as unknown as typeof window.matchMedia;
    try {
      await renderMenu(
        createElement(
          MenuSubmenu,
          { label: "Move to" },
          createElement(Row, { key: "a" }, "First"),
          createElement(Row, { key: "b" }, "Second"),
        ),
      );
      const parent = host.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
      const press = async (key: string) => {
        await act(async () => {
          document.dispatchEvent(
            new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
          );
        });
      };
      await act(async () => {
        parent.click();
      });
      await press("ArrowLeft");
      expect(parent.getAttribute("aria-expanded")).toBe("true"); // no focus in card, stays open
      await act(async () => {
        parent.focus();
      });
      await press("ArrowRight");
      expect(document.activeElement?.textContent).toBe("First");
      await press("ArrowLeft");
      expect(parent.getAttribute("aria-expanded")).toBe("false");
      expect(cardElement()?.getAttribute("data-leaving")).toBe("true");
      await press("ArrowRight");
      expect(parent.getAttribute("aria-expanded")).toBe("true");
      expect(cardHidden()).toBe(false);
      expect(document.activeElement?.textContent).toBe("First");
      await act(async () => {
        vi.advanceTimersByTime(130);
      });
      expect(cardHidden()).toBe(false);
    } finally {
      window.matchMedia = originalMatchMedia;
      vi.useRealTimers();
    }
  });

  it("still opens a submenu when ArrowDown walks onto its parent row", async () => {
    await renderItemsMenu([
      { id: "plain", label: "Plain" },
      {
        id: "more",
        label: "More",
        submenu: [
          { id: "sub-a", label: "Sub A" },
          { id: "sub-b", label: "Sub B" },
        ],
      },
    ]);
    const plain = Array.from(
      host.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'),
    ).find((button) => button.textContent === "Plain")!;
    await act(async () => {
      plain.focus();
    });
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
      );
    });
    const parent = host.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
    expect(document.activeElement).toBe(parent);
    expect(parent.getAttribute("aria-expanded")).toBe("true");
    expect(cardHidden()).toBe(false);
  });

  it("keeps the primary list scrollable with component submenu groups, but not data submenus", async () => {
    await renderMenu(
      createElement(
        "div",
        null,
        createElement(
          MenuSubmenu,
          { label: "Inline", inline: true },
          createElement(Row, { key: "a" }, "Inline A"),
          createElement(Row, { key: "b" }, "Inline B"),
        ),
        createElement(
          MenuSubmenu,
          { label: "Group" },
          createElement(Row, { key: "c" }, "First"),
          createElement(Row, { key: "d" }, "Second"),
        ),
      ),
    );
    const list = primaryList();
    expect(list).toBeDefined();
    expect(list?.classList.contains(css.scrollable)).toBe(true);

    await act(async () => {
      root.unmount();
    });
    root = createRoot(host);
    await renderItemsMenu([
      { id: "plain", label: "Plain" },
      { id: "more", label: "More", submenu: [{ id: "sub-a", label: "Sub A" }] },
    ]);
    expect(primaryList()?.classList.contains(css.scrollable)).toBe(false);
  });

  it("places the desktop submenu card with fixed viewport coordinates and follows list scroll", async () => {
    await renderMenu(
      createElement(
        MenuSubmenu,
        { label: "Open with" },
        createElement(Row, { key: "a" }, "First"),
        createElement(Row, { key: "b" }, "Second"),
      ),
    );
    const wrapper = host.querySelector<HTMLElement>("[data-menu-submenu-id]")!;
    const card = cardElement()!;
    let parentRect = {
      left: 100,
      top: 200,
      right: 300,
      bottom: 234,
      width: 200,
      height: 34,
    };
    vi.spyOn(wrapper, "getBoundingClientRect").mockImplementation(
      () => parentRect as unknown as DOMRect,
    );
    Object.defineProperty(card, "offsetWidth", { configurable: true, value: 200 });
    Object.defineProperty(card, "offsetHeight", { configurable: true, value: 100 });
    expect(card.style.position).toBe("fixed");

    const parent = wrapper.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
    await act(async () => {
      parent.click();
    });
    expect(cardHidden()).toBe(false);
    expect(card.style.position).toBe("fixed");
    // parent (100, 200) + resolveSubmenuPlacement offset (210, -4).
    expect(card.style.left).toBe("310px");
    expect(card.style.top).toBe("196px");

    parentRect = { ...parentRect, left: 50, top: 100, right: 250, bottom: 134 };
    const viewport = primaryList()?.querySelector<HTMLElement>('[role="presentation"]');
    await act(async () => {
      viewport?.dispatchEvent(new Event("scroll"));
      await flushFrame();
    });
    expect(card.style.left).toBe("260px");
    expect(card.style.top).toBe("96px");

    // A window-level scroll (e.g. an ancestor scroller) is tracked too.
    parentRect = { ...parentRect, left: 50, top: 120, right: 250, bottom: 154 };
    await act(async () => {
      window.dispatchEvent(new Event("scroll"));
      await flushFrame();
    });
    expect(card.style.top).toBe("116px");
  });

  it("keeps stateful rows mounted when the group switches between one and several visible rows", async () => {
    let setOtherVisible: (visible: boolean) => void = () => {};
    let mounts = 0;
    function StatefulRow() {
      const [captured] = useState(() => {
        mounts += 1;
        return `draft-${mounts}`;
      });
      const [failed, setFailed] = useState(false);
      return createElement(
        MenuItemButton,
        { onSelect: () => setFailed(true) },
        `${captured}:${failed ? "failed" : "idle"}`,
      );
    }
    function Host() {
      const [otherVisible, setVisible] = useState(true);
      setOtherVisible = setVisible;
      return createElement(
        MenuSubmenu,
        { label: "Copy" },
        createElement(StatefulRow, { key: "stateful" }),
        otherVisible ? createElement(Row, { key: "other" }, "Other") : null,
      );
    }
    await renderMenu(createElement(Host));
    const initialMounts = mounts;
    const parent = host.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
    await act(async () => {
      parent.click();
    });
    const statefulButton = () =>
      Array.from(host.querySelectorAll<HTMLButtonElement>("button[role='menuitem']")).find(
        (button) => button.textContent?.startsWith("draft-"),
      );
    await act(async () => {
      statefulButton()?.click();
    });
    expect(statefulButton()?.textContent).toBe(`draft-${initialMounts}:failed`);

    // 2 visible rows -> 1 visible row: the group flattens into a top-level row.
    await act(async () => {
      setOtherVisible(false);
    });
    expect(host.querySelector('button[aria-haspopup="menu"]')).toBeNull();
    expect(statefulButton()?.closest("[data-menu-submenu-card]")).toBeNull();
    expect(statefulButton()?.textContent).toBe(`draft-${initialMounts}:failed`);
    expect(mounts).toBe(initialMounts);
    await act(async () => {
      statefulButton()?.focus();
    });
    expect(document.activeElement).toBe(statefulButton());

    // Back to 2 visible rows: the card returns with the same row instance.
    await act(async () => {
      setOtherVisible(true);
    });
    expect(host.querySelector('button[aria-haspopup="menu"]')).not.toBeNull();
    expect(
      host.querySelector("[data-menu-submenu-card] button[role='menuitem']")?.textContent,
    ).toBe(`draft-${initialMounts}:failed`);
    expect(mounts).toBe(initialMounts);
  });

  it("keeps the desktop submenu open when its parent row is clicked", async () => {
    const onClose = await renderMenu(
      createElement(
        MenuSubmenu,
        { label: "Open with" },
        createElement(Row, { key: "a" }, "First"),
        createElement(Row, { key: "b" }, "Second"),
      ),
    );
    const parent = host.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
    // Closed -> click opens.
    await act(async () => {
      parent.click();
    });
    expect(parent.getAttribute("aria-expanded")).toBe("true");
    expect(cardHidden()).toBe(false);

    // Hover opens; clicking the same parent row keeps it open.
    await act(async () => {
      parent.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    expect(parent.getAttribute("aria-expanded")).toBe("true");
    await act(async () => {
      parent.click();
    });
    expect(parent.getAttribute("aria-expanded")).toBe("true");
    expect(cardHidden()).toBe(false);
    expect(onClose).not.toHaveBeenCalled();

    // Escape closes the submenu; keyboard focus opens it, and activation keeps it open.
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(parent.getAttribute("aria-expanded")).toBe("false");
    await act(async () => {
      parent.blur();
    });
    await act(async () => {
      parent.focus();
    });
    expect(parent.getAttribute("aria-expanded")).toBe("true");
    await act(async () => {
      parent.click();
    });
    expect(parent.getAttribute("aria-expanded")).toBe("true");
    expect(cardHidden()).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
  });
  it("repositions a desktop submenu card after a portal menu moves on resize", async () => {
    const originalWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1200 });
    try {
      const anchorRect = {
        left: 600,
        top: 100,
        right: 708,
        bottom: 132,
        width: 108,
        height: 32,
        x: 600,
        y: 100,
        toJSON: () => ({}),
      };
      await renderMenu(
        createElement(
          MenuSubmenu,
          { label: "Open with" },
          createElement(Row, { key: "a" }, "First"),
          createElement(Row, { key: "b" }, "Second"),
        ),
        vi.fn(),
        { portal: true, side: "right", getAnchorRect: () => anchorRect as unknown as DOMRect },
      );
      const list = Array.from(document.querySelectorAll<HTMLElement>('[role="menu"]')).find(
        (element) => !element.hasAttribute("data-menu-submenu-card"),
      )!;
      Object.defineProperty(list, "offsetWidth", { configurable: true, value: 200 });
      Object.defineProperty(list, "offsetHeight", { configurable: true, value: 300 });
      const wrapper = document.querySelector<HTMLElement>("[data-menu-submenu-id]")!;
      const card = document.querySelector<HTMLElement>("[data-menu-submenu-card]")!;
      Object.defineProperty(card, "offsetWidth", { configurable: true, value: 200 });
      Object.defineProperty(card, "offsetHeight", { configurable: true, value: 100 });
      vi.spyOn(wrapper, "getBoundingClientRect").mockImplementation(() => {
        const left = Number.parseFloat(list.style.left) + 12;
        const top = Number.parseFloat(list.style.top) + 60;
        return {
          left,
          top,
          right: left + 136,
          bottom: top + 34,
          width: 136,
          height: 34,
          x: left,
          y: top,
          toJSON: () => ({}),
        } as DOMRect;
      });
      const parent = wrapper.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
      await act(async () => {
        parent.click();
      });
      expect(list.style.left).toBe("712px");
      expect(card.style.left).toBe("870px");
      expect(card.style.top).toBe("156px");

      Object.defineProperty(window, "innerWidth", { configurable: true, value: 800 });
      await act(async () => {
        window.dispatchEvent(new Event("resize"));
        await flushFrame();
        await flushFrame();
      });
      expect(list.style.left).toBe("588px");
      expect(card.style.left).toBe("390px");
      expect(card.style.top).toBe("156px");
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
    }
  });

  it("keeps nested inline rows inside an outer card marked as submenu rows", async () => {
    await renderMenu(
      createElement(
        "div",
        null,
        createElement(
          MenuSubmenu,
          { label: "Outer" },
          createElement(Row, { key: "a" }, "First"),
          createElement(
            MenuSubmenu,
            { key: "nested", inline: true },
            createElement(Row, { key: "nested-row" }, "Nested"),
          ),
        ),
        createElement(
          MenuSubmenu,
          { key: "top-inline", inline: true },
          createElement(Row, { key: "top-a" }, "Top A"),
        ),
      ),
    );
    const parents = host.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="menu"]');
    await act(async () => {
      parents[0]?.click();
    });
    const card = cardElement()!;
    const nested = Array.from(
      card.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'),
    ).find((button) => button.textContent === "Nested");
    expect(nested).toBeDefined();
    expect(nested?.hasAttribute("data-menu-submenu-item")).toBe(true);
    const topA = Array.from(
      host.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'),
    ).find((button) => button.textContent === "Top A");
    expect(topA).toBeDefined();
    expect(topA?.hasAttribute("data-menu-submenu-item")).toBe(false);
  });

  it("clears the inner card highlight when the group collapses to a single row", async () => {
    let setOtherVisible: (visible: boolean) => void = () => {};
    let mounts = 0;
    function CountedRow() {
      useState(() => {
        mounts += 1;
        return true;
      });
      return createElement(Row, null, "First");
    }
    function Host() {
      const [otherVisible, setVisible] = useState(true);
      setOtherVisible = setVisible;
      return createElement(
        MenuSubmenu,
        { label: "Group" },
        createElement(CountedRow, { key: "first" }),
        otherVisible ? createElement(Row, { key: "other" }, "Other") : null,
      );
    }
    await renderMenu(createElement(Host));
    const parent = host.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
    await act(async () => {
      parent.click();
    });
    const initialMounts = mounts;
    const card = cardElement()!;
    const inner = card.querySelector<HTMLElement>('[role="presentation"]')!;
    const indicator = inner.querySelector<HTMLElement>(':scope > span[aria-hidden="true"]')!;
    vi.spyOn(inner, "getBoundingClientRect").mockImplementation(
      () =>
        ({
          left: 0,
          top: 100,
          right: 200,
          bottom: 300,
          width: 200,
          height: 200,
          x: 0,
          y: 100,
          toJSON: () => ({}),
        }) as DOMRect,
    );
    const first = Array.from(
      card.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'),
    ).find((button) => button.textContent === "First")!;
    vi.spyOn(first, "getBoundingClientRect").mockImplementation(
      () =>
        ({
          left: 0,
          top: 110,
          right: 200,
          bottom: 144,
          width: 200,
          height: 34,
          x: 0,
          y: 110,
          toJSON: () => ({}),
        }) as DOMRect,
    );
    await act(async () => {
      first.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
    });
    expect(inner.hasAttribute("data-highlight-active")).toBe(true);
    expect(indicator.style.opacity).toBe("1");

    await act(async () => {
      setOtherVisible(false);
    });
    expect(mounts).toBe(initialMounts);
    expect(inner.isConnected).toBe(true);
    expect(inner.hasAttribute("data-highlight-active")).toBe(false);
    expect(inner.hasAttribute("data-highlight-inactive")).toBe(true);
    expect(indicator.style.opacity).toBe("0");
    expect(inner.hasAttribute("data-highlight-disabled")).toBe(false);

    await act(async () => {
      setOtherVisible(true);
    });
    expect(inner.isConnected).toBe(true);
    expect(inner.hasAttribute("data-highlight-inactive")).toBe(false);
    expect(mounts).toBe(initialMounts);
  });
  it("remeasures the desktop submenu card when menu content shifts its parent row", async () => {
    let setTopVisible: (visible: boolean) => void = () => {};
    function Host() {
      const [topVisible, setVisible] = useState(true);
      setTopVisible = setVisible;
      return createElement(
        "div",
        null,
        topVisible ? createElement(Row, { key: "top" }, "Top") : null,
        createElement(
          MenuSubmenu,
          { label: "Copy" },
          createElement(Row, { key: "a" }, "First"),
          createElement(Row, { key: "b" }, "Second"),
        ),
      );
    }
    await renderMenu(createElement(Host));
    const wrapper = host.querySelector<HTMLElement>("[data-menu-submenu-id]")!;
    const card = cardElement()!;
    let parentRect = {
      left: 100,
      top: 200,
      right: 300,
      bottom: 234,
      width: 200,
      height: 34,
    };
    vi.spyOn(wrapper, "getBoundingClientRect").mockImplementation(
      () => parentRect as unknown as DOMRect,
    );
    Object.defineProperty(card, "offsetWidth", { configurable: true, value: 200 });
    Object.defineProperty(card, "offsetHeight", { configurable: true, value: 100 });
    const parent = wrapper.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
    await act(async () => {
      parent.click();
    });
    expect(cardHidden()).toBe(false);
    expect(card.style.left).toBe("310px");
    expect(card.style.top).toBe("196px");

    // A row above disappears, shifting the parent row up 34px while the main card stays put.
    parentRect = { ...parentRect, top: 166, bottom: 200 };
    await act(async () => {
      setTopVisible(false);
    });
    await act(async () => {
      await Promise.resolve();
      await flushFrame();
      await flushFrame();
    });
    expect(card.style.left).toBe("310px");
    expect(card.style.top).toBe("162px");
  });

  it("hides an expanded desktop submenu card immediately when the parent menu starts leaving", async () => {
    vi.useFakeTimers();
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockReturnValue({
      matches: false,
      media: "",
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }) as unknown as typeof window.matchMedia;
    try {
      const renderOpen = async (open: boolean) => {
        await act(async () => {
          root.render(
            createElement(
              Menu,
              {
                open,
                onClose: vi.fn(),
                anchor: createElement("button", { type: "button" }, "Open"),
              },
              createElement(
                MenuSubmenu,
                { label: "Copy" },
                createElement(Row, { key: "a" }, "First"),
                createElement(Row, { key: "b" }, "Second"),
              ),
            ),
          );
        });
      };
      await renderOpen(true);
      const parent = host.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
      await act(async () => {
        parent.click();
      });
      const card = cardElement()!;
      expect(cardHidden()).toBe(false);
      expect(card.style.display).not.toBe("none");

      // Closing starts the parent exit transform; the fixed card must hide on that same frame.
      await renderOpen(false);
      expect(primaryList()?.getAttribute("data-leaving")).toBe("true");
      expect(cardHidden()).toBe(true);
      expect(card.style.display).toBe("none");
      expect(card.getAttribute("data-leaving")).toBeNull();
    } finally {
      window.matchMedia = originalMatchMedia;
      vi.useRealTimers();
    }
  });
});

describe("resolveSubmenuPlacement", () => {
  it("opens to the right by default with a small upward offset", () => {
    expect(
      resolveSubmenuPlacement({
        parent: { left: 100, top: 100, right: 300 },
        card: { width: 200, height: 100 },
        viewport: { width: 1000, height: 800 },
      }),
    ).toEqual({ side: "right", left: 210, top: -4 });
  });

  it("flips to the left when the right side runs out of room and clamps vertically", () => {
    expect(
      resolveSubmenuPlacement({
        parent: { left: 800, top: 700, right: 990 },
        card: { width: 300, height: 200 },
        viewport: { width: 1000, height: 800 },
      }),
    ).toEqual({ side: "left", left: -310, top: -112 });
  });

  it("clamps into the viewport top when neither side has room", () => {
    const placement = resolveSubmenuPlacement({
      parent: { left: 10, top: 2, right: 200 },
      card: { width: 400, height: 100 },
      viewport: { width: 300, height: 800 },
    });
    expect(placement.side).toBe("right");
    expect(placement.left).toBe(2);
    expect(placement.top).toBe(10);
  });
});
