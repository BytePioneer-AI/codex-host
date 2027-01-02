// @vitest-environment jsdom

import { act, createElement, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Menu } from "../src/Menu.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("Menu effect stability", () => {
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

  it("does not re-register listeners when inline onClose or getAnchorRect change while open or closed", async () => {
    const addDocListener = vi.spyOn(document, "addEventListener");
    const addWinListener = vi.spyOn(window, "addEventListener");
    const closeCalls: number[] = [];

    const renderMenu = (open: boolean, revision: number) =>
      createElement(Menu, {
        open,
        portal: true,
        onClose: () => {
          closeCalls.push(revision);
        },
        getAnchorRect: () => new DOMRect(10, 20, 40, 20),
        items: [{ id: "one", label: "One" }],
        anchor: createElement("button", { type: "button" }, "Open"),
      });

    await act(async () => {
      root.render(renderMenu(true, 1));
    });

    const docAddsAfterOpen = addDocListener.mock.calls.length;
    const winAddsAfterOpen = addWinListener.mock.calls.length;

    await act(async () => {
      root.render(renderMenu(true, 2));
    });

    expect(addDocListener.mock.calls.length).toBe(docAddsAfterOpen);
    expect(addWinListener.mock.calls.length).toBe(winAddsAfterOpen);

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(closeCalls).toEqual([2]);

    await act(async () => {
      root.render(renderMenu(false, 3));
      root.render(renderMenu(false, 4));
    });

    expect(addDocListener.mock.calls.length).toBe(docAddsAfterOpen);
    expect(addWinListener.mock.calls.length).toBe(winAddsAfterOpen);
  });

  it("survives bursts of external-store updates after closing without nested update overflow", async () => {
    let revision = 0;
    const listeners = new Set<() => void>();
    const store = {
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      getSnapshot: () => revision,
      bump: () => {
        revision += 1;
        for (const listener of [...listeners]) listener();
      },
    };

    let openState = true;
    function Host() {
      const tick = useSyncExternalStore(store.subscribe, store.getSnapshot);
      return createElement(
        "div",
        { "data-tick": tick },
        createElement(Menu, {
          open: openState,
          portal: true,
          onClose: () => {
            openState = false;
          },
          getAnchorRect: () => new DOMRect(10, 20, 40, 20),
          items: [{ id: "one", label: "One" }],
          anchor: createElement("button", { type: "button" }, "Open"),
        }),
      );
    }

    await act(async () => {
      root.render(createElement(Host));
    });

    openState = false;
    await act(async () => {
      store.bump();
    });

    await act(async () => {
      for (let i = 0; i < 70; i += 1) {
        store.bump();
      }
    });

    expect(host.querySelector("[data-tick]")?.getAttribute("data-tick")).toBe("71");
  });

  it("renders directional submenu presence exit and keeps submenu rows isolated from main sliding highlight", async () => {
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
      const onSelect = vi.fn();
      await act(async () => {
        root.render(
          createElement(Menu, {
            open: true,
            onClose: vi.fn(),
            onSelect,
            items: [
              { type: "label", id: "grp", text: "Group" },
              {
                id: "more",
                label: "More",
                submenu: [
                  { id: "sub-1", label: "Sub One" },
                  { id: "sub-2", label: "Sub Two", danger: true },
                ],
              },
              { type: "separator", id: "sep" },
              { id: "plain", label: "Plain" },
            ],
            anchor: createElement("button", { type: "button" }, "Open"),
          }),
        );
      });

      const parentBtn = host.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]');
      expect(parentBtn).not.toBeNull();

      await act(async () => {
        parentBtn?.focus();
      });

      const submenu = host.querySelector<HTMLElement>('[role="menu"] [role="menu"]');
      expect(submenu).not.toBeNull();
      expect(submenu?.getAttribute("data-animate-side")).toBe("right");
      expect(submenu?.getAttribute("data-leaving")).toBeNull();
      expect(submenu?.querySelectorAll("button[data-menu-submenu-item]").length).toBe(2);

      // Focusing another top-level item triggers the 120ms submenu presence exit.
      const plainBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
        (btn) => btn.textContent === "Plain",
      );
      await act(async () => {
        plainBtn?.focus();
      });

      const leavingSubmenu = host.querySelector<HTMLElement>('[role="menu"] [role="menu"]');
      expect(leavingSubmenu?.getAttribute("data-leaving")).toBe("true");

      await act(async () => {
        vi.advanceTimersByTime(130);
      });

      expect(host.querySelector('[role="menu"] [role="menu"]')).toBeNull();
    } finally {
      window.matchMedia = originalMatchMedia;
      vi.useRealTimers();
    }
  });

  it("does not poll requestAnimationFrame while open and idle, and coalesces external scroll/resize updates", async () => {
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(144);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(44);
    const rafCallbacks: FrameRequestCallback[] = [];
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback: FrameRequestCallback) => {
        rafCallbacks.push(callback);
        return rafCallbacks.length;
      });
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

    let anchorTop = 20;
    const getAnchorRect = vi.fn(() => new DOMRect(10, anchorTop, 40, 20));

    await act(async () => {
      root.render(
        createElement(Menu, {
          open: true,
          portal: true,
          onClose: vi.fn(),
          getAnchorRect,
          items: [{ id: "one", label: "One" }],
          anchor: createElement("button", { type: "button" }, "Open"),
        }),
      );
    });

    // Synchronous initial placement succeeded -> zero rAF polling scheduled while idle.
    expect(rafSpy).not.toHaveBeenCalled();

    // Scrolling inside the menu's own list must not schedule placement work.
    const menuList = document.body.querySelector<HTMLElement>('[role="menu"]');
    expect(menuList).not.toBeNull();
    await act(async () => {
      menuList?.dispatchEvent(new Event("scroll", { bubbles: false }));
    });
    expect(rafSpy).not.toHaveBeenCalled();

    // External scroll + resize coalesce into a single rAF callback and update position.
    anchorTop = 90;
    await act(async () => {
      window.dispatchEvent(new Event("scroll"));
      window.dispatchEvent(new Event("resize"));
    });
    expect(rafSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      rafCallbacks[0]?.(16);
    });
    // Running the coalesced callback must NOT schedule another frame.
    expect(rafSpy).toHaveBeenCalledTimes(1);
    expect(menuList?.style.top).toBe("114px");

    await act(async () => {
      root.render(
        createElement(Menu, {
          open: false,
          portal: true,
          onClose: vi.fn(),
          getAnchorRect,
          items: [{ id: "one", label: "One" }],
          anchor: createElement("button", { type: "button" }, "Open"),
        }),
      );
    });
    expect(cancelSpy).not.toHaveBeenCalled();
  });

  it("keeps an unmeasured anchored menu hidden until it can open above the row", async () => {
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(160);
    const height = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(0);
    let nextFrame: FrameRequestCallback | undefined;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      nextFrame = callback;
      return 1;
    });

    await act(async () => {
      root.render(
        createElement(Menu, {
          open: true,
          portal: true,
          onClose: vi.fn(),
          getAnchorRect: () => new DOMRect(20, window.innerHeight - 76, 250, 32),
          items: [{ id: "one", label: "One" }],
          anchor: createElement("button", { type: "button" }, "Open"),
        }),
      );
    });

    const menu = document.body.querySelector<HTMLElement>('[role="menu"]');
    expect(menu?.style.visibility).toBe("hidden");
    expect(menu?.hasAttribute("data-placed")).toBe(false);

    height.mockReturnValue(240);
    await act(async () => nextFrame?.(16));

    expect(menu?.style.visibility).toBe("");
    expect(menu?.getAttribute("data-side")).toBe("top");
    expect(menu?.style.top).toBe(`${window.innerHeight - 320}px`);
  });
});
