// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import {
  createSlotRenderer,
  SlotErrorBoundary,
  type SlotErrorDiagnosticRecord,
} from "../src/client/scoped-slots.tsx";
import { SlotRegistry } from "../src/client/registry.ts";
import { clearShellCachesAndReload } from "../src/client/SlotErrorFallback.tsx";

describe("SlotErrorBoundary recovery and diagnostics", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    localStorage.clear();
    delete (globalThis as { __CODEXHOST_SLOT_ERRORS__?: unknown }).__CODEXHOST_SLOT_ERRORS__;
  });

  afterEach(() => {
    container.remove();
    vi.restoreAllMocks();
  });

  it("renders a recoverable sidebar fallback with retry and persists real error diagnostics", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const onEntryError = vi.fn();
    let shouldThrow = true;

    function FlakySidebar() {
      if (shouldThrow) throw new Error("boom in sidebar.workspaces");
      return createElement("div", { "data-testid": "sidebar-ok" }, "Sessions");
    }

    const root = createRoot(container);
    act(() => {
      root.render(
        createElement(
          SlotErrorBoundary,
          {
            slotKey: "sidebar.workspaces",
            onEntryError,
            showDefaultFallback: true,
          },
          createElement(FlakySidebar),
        ),
      );
    });

    expect(onEntryError).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-slot-error="sidebar.workspaces"]')).not.toBeNull();
    expect(container.querySelector('[data-slot-error-action="retry"]')).not.toBeNull();
    expect(container.querySelector('[data-slot-error-action="reload"]')).not.toBeNull();
    expect(container.querySelector('[data-slot-error-action="copy-error"]')).not.toBeNull();

    const stored = JSON.parse(
      localStorage.getItem("codexhost.slotErrors.v1") ?? "[]",
    ) as SlotErrorDiagnosticRecord[];
    expect(stored).toHaveLength(1);
    expect(stored[0]?.slotKey).toBe("sidebar.workspaces");
    expect(stored[0]?.message).toBe("boom in sidebar.workspaces");
    expect(stored[0]?.stack).toContain("boom in sidebar.workspaces");
    expect(stored[0]?.componentStack).toContain("FlakySidebar");

    const globalErrors = (globalThis as { __CODEXHOST_SLOT_ERRORS__?: SlotErrorDiagnosticRecord[] })
      .__CODEXHOST_SLOT_ERRORS__;
    expect(globalErrors).toHaveLength(1);
    expect(globalErrors?.[0]?.message).toBe("boom in sidebar.workspaces");

    shouldThrow = false;
    const retryButton = container.querySelector<HTMLButtonElement>(
      '[data-slot-error-action="retry"]',
    );
    act(() => {
      retryButton?.click();
    });

    expect(container.querySelector('[data-slot-error="sidebar.workspaces"]')).toBeNull();
    expect(container.querySelector('[data-testid="sidebar-ok"]')?.textContent).toBe("Sessions");
    expect(consoleError).toHaveBeenCalled();

    act(() => {
      root.unmount();
    });
  });

  it("renders a visible full-viewport recovery card when the sole root slot crashes and exposes Android host switching", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const openHostSwitcher = vi.fn();
    (
      window as unknown as {
        __codexhostAndroidHostSwitcher?: { openHostSwitcher: () => void };
      }
    ).__codexhostAndroidHostSwitcher = { openHostSwitcher };

    let shouldThrow = true;
    const BrokenRoot = () => {
      if (shouldThrow) throw new Error("root render exploded");
      return createElement("main", { "data-testid": "root-ok" }, "App Ready");
    };

    const emptyBinding = { key: undefined, ctx: undefined, standard: {} };
    const ctx = new Context();
    const slots = new SlotRegistry(ctx);
    slots.installScope("session", {
      current: {
        getSnapshot: () => emptyBinding,
        subscribe: () => () => {},
      },
      onRelease: () => () => {},
    });
    slots.install(createSlotRenderer());
    slots.register({ name: "root" }, BrokenRoot);

    const root = createRoot(container);
    act(() => {
      root.render(slots.renderSlot("root", {}));
    });

    const card = container.querySelector('[data-slot-error="root"]');
    expect(card).not.toBeNull();
    expect(card?.getAttribute("role")).toBe("alert");
    expect(container.querySelector('[data-slot-error-action="retry"]')).not.toBeNull();
    expect(container.querySelector('[data-slot-error-action="reload"]')).not.toBeNull();
    const switchBtn = container.querySelector<HTMLButtonElement>(
      '[data-slot-error-action="switch-host"]',
    );
    expect(switchBtn).not.toBeNull();
    switchBtn?.click();
    expect(openHostSwitcher).toHaveBeenCalledTimes(1);

    shouldThrow = false;
    const retryBtn = container.querySelector<HTMLButtonElement>('[data-slot-error-action="retry"]');
    act(() => {
      retryBtn?.click();
    });
    expect(container.querySelector('[data-testid="root-ok"]')?.textContent).toBe("App Ready");
    expect(consoleError).toHaveBeenCalled();

    delete (window as unknown as { __codexhostAndroidHostSwitcher?: unknown })
      .__codexhostAndroidHostSwitcher;
    act(() => {
      root.unmount();
    });
    await ctx.fiber.dispose();
  });

  it("abdicates to a surviving root entry first, then renders visible fallback when the last root entry crashes", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const events: string[] = [];
    let failFallback = true;
    const BrokenPrimary = () => {
      events.push("primary");
      throw new Error("primary root crashed");
    };
    const BrokenFallback = () => {
      events.push("fallback");
      if (failFallback) throw new Error("fallback root crashed");
      return createElement("main", { "data-testid": "fallback-recovered" }, "Recovered");
    };

    const emptyBinding = { key: undefined, ctx: undefined, standard: {} };
    const ctx = new Context();
    const slots = new SlotRegistry(ctx);
    slots.installScope("session", {
      current: {
        getSnapshot: () => emptyBinding,
        subscribe: () => () => {},
      },
      onRelease: () => () => {},
    });
    slots.install(createSlotRenderer());
    // Lower priority wins first in single-slot shadowing.
    slots.register({ name: "root", priority: 0 }, BrokenPrimary);
    slots.register({ name: "root", priority: 1 }, BrokenFallback);

    const root = createRoot(container);
    act(() => {
      root.render(slots.renderSlot("root", {}));
    });

    expect(events).toContain("primary");
    expect(events).toContain("fallback");
    expect(container.querySelector('[data-slot-error="root"]')?.getAttribute("role")).toBe("alert");
    expect(container.querySelector('[data-slot-error-action="reload"]')).not.toBeNull();
    const retryBtn = container.querySelector<HTMLButtonElement>('[data-slot-error-action="retry"]');
    expect(retryBtn).not.toBeNull();

    failFallback = false;
    act(() => {
      retryBtn?.click();
    });
    expect(container.querySelector('[data-testid="fallback-recovered"]')?.textContent).toBe(
      "Recovered",
    );
    expect(consoleError).toHaveBeenCalled();

    act(() => {
      root.unmount();
    });
    await ctx.fiber.dispose();
  });

  it("clears shell and asset caches before reloading in clearShellCachesAndReload", async () => {
    const swMessages: unknown[] = [];
    const deletedCaches: string[] = [];
    let reloads = 0;

    await clearShellCachesAndReload(
      {
        location: {
          reload: () => {
            reloads += 1;
          },
        },
        navigator: {
          serviceWorker: {
            controller: {
              postMessage: (msg) => swMessages.push(msg),
            },
          },
        },
        caches: {
          delete: async (name) => {
            deletedCaches.push(name);
            return true;
          },
        },
      },
      100,
    );

    expect(swMessages).toEqual([{ type: "codexhost/clear-shell-cache" }]);
    expect(deletedCaches).toEqual(["codexhost-shell-v1", "codexhost-assets-v1"]);
    expect(reloads).toBe(1);
  });
});
