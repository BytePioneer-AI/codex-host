// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BottomSheet } from "../src/BottomSheet.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("BottomSheet", () => {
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
    document.body.style.overflow = "";
    document.body.style.overscrollBehavior = "";
    vi.restoreAllMocks();
  });

  it("portals a modal dialog, locks background scroll, and closes on scrim click or Escape", async () => {
    const onClose = vi.fn();

    await act(async () => {
      root.render(
        createElement(
          BottomSheet,
          { open: true, onClose, title: "Group controls", dataSheet: "test-sheet" },
          createElement("button", { type: "button" }, "Action"),
        ),
      );
    });

    const dialog = document.body.querySelector<HTMLElement>(
      '[role="dialog"][aria-modal="true"][data-bottom-sheet="test-sheet"]',
    );
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute("aria-label")).toBe("Group controls");
    expect(document.body.style.overflow).toBe("hidden");

    const scrim = document.body.querySelector<HTMLElement>("[data-bottom-sheet-scrim]");
    expect(scrim).not.toBeNull();
    await act(async () => {
      scrim?.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(2);

    await act(async () => {
      root.render(
        createElement(
          BottomSheet,
          { open: false, onClose, title: "Group controls", dataSheet: "test-sheet" },
          createElement("button", { type: "button" }, "Action"),
        ),
      );
    });

    expect(document.body.style.overflow).toBe("");
    expect(document.body.querySelector('[data-bottom-sheet="test-sheet"]')).toBeNull();
  });
});
