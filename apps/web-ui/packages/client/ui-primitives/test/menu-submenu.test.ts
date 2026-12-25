// @vitest-environment jsdom

import { act, createElement, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Menu, MenuItemButton } from "../src/Menu.tsx";
import { MenuSubmenu, resolveSubmenuPlacement } from "../src/MenuSubmenu.tsx";
import { PhoneSidebarProvider } from "../src/PhoneSidebarView.tsx";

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
        parent.click();
      });
      await act(async () => {
        vi.advanceTimersByTime(130);
      });
      expect(cardHidden()).toBe(true);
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
