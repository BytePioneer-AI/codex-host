// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SlotErrorBoundary, type SlotErrorDiagnosticRecord } from "../src/client/scoped-slots.tsx";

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
});
