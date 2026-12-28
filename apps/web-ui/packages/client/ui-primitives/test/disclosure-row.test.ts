// @vitest-environment jsdom

import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DisclosureRow } from "../src/DisclosureRow.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function mockReducedMotion(matches: boolean) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)" ? matches : false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

function ControlledDisclosure({
  running = false,
  shimmer,
  trailingMeta,
}: {
  running?: boolean;
  shimmer?: boolean;
  trailingMeta?: string;
}) {
  const [open, setOpen] = useState(false);
  return createElement(
    DisclosureRow,
    {
      icon: createElement("span", { "data-testid": "icon" }, "*"),
      title: "Thinking",
      open,
      expandable: true,
      expandOnRowClick: true,
      running,
      shimmer,
      trailingMeta: trailingMeta
        ? createElement("span", { "data-testid": "meta" }, trailingMeta)
        : undefined,
      onToggle: () => setOpen((prev) => !prev),
    },
    createElement("div", { "data-testid": "panel-body" }, "Reasoning body"),
  );
}

describe("DisclosureRow", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
    document.body.innerHTML = "";
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([false, true])(
    "toggles open and closed without throwing when prefers-reduced-motion=%s",
    (reducedMotion) => {
      mockReducedMotion(reducedMotion);
      act(() => {
        root.render(createElement(ControlledDisclosure));
      });

      const row = host.querySelector<HTMLElement>("[data-disclosure-row]");
      expect(row).not.toBeNull();
      expect(host.querySelector('[data-testid="panel-body"]')).toBeNull();

      act(() => {
        row!.click();
      });
      expect(row!.getAttribute("aria-expanded")).toBe("true");
      expect(host.querySelector('[data-testid="panel-body"]')?.textContent).toBe("Reasoning body");

      act(() => {
        row!.click();
      });
      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(row!.getAttribute("aria-expanded")).toBe("false");
      expect(host.querySelector('[data-testid="panel-body"]')).toBeNull();
    },
  );

  it("decouples shimmer from running and renders trailingMeta outside TextShimmer", () => {
    mockReducedMotion(true);
    act(() => {
      root.render(
        createElement(ControlledDisclosure, {
          running: true,
          shimmer: false,
          trailingMeta: "12s",
        }),
      );
    });

    expect(host.querySelector('[data-shimmer="true"]')).toBeNull();
    const meta = host.querySelector<HTMLElement>('[data-testid="meta"]');
    expect(meta?.textContent).toBe("12s");
    expect(meta?.closest("[data-shimmer]")).toBeNull();
  });
});
