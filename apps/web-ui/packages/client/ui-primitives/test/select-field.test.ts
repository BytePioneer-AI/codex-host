// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SelectField, type SelectFieldOption } from "../src/SelectField.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeOptions(count: number): readonly SelectFieldOption<string>[] {
  return Array.from({ length: count }, (_, index) => {
    const num = index + 1;
    return {
      value: `opt-${num}`,
      label: `Session #${num}`,
      description: `workspace-${num}`,
    };
  });
}

describe("SelectField lazy menu and maxVisibleOptions", () => {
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

  it("mounts zero dropdown rows while closed and still displays selected values past maxVisibleOptions", async () => {
    const options = makeOptions(80);
    await act(async () => {
      root.render(
        createElement(SelectField<string>, {
          value: "opt-65",
          options,
          onChange: vi.fn(),
          searchable: true,
          maxVisibleOptions: 50,
          overflowHint: ({ shown, total }) => `Showing ${shown} of ${total}`,
          ariaLabel: "Choose session",
        }),
      );
    });

    const trigger = host.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]');
    expect(trigger).not.toBeNull();
    expect(trigger?.textContent).toContain("Session #65");
    expect(trigger?.textContent).toContain("workspace-65");
    expect(document.body.querySelectorAll('[role="menuitem"]').length).toBe(0);
  });

  it("caps rendered rows to maxVisibleOptions, displays overflowHint, and still finds items past the cap via search", async () => {
    const options = makeOptions(80);
    const onChange = vi.fn();

    await act(async () => {
      root.render(
        createElement(SelectField<string>, {
          value: "opt-65",
          options,
          onChange,
          searchable: true,
          maxVisibleOptions: 50,
          overflowHint: ({ shown, total }) => `Showing ${shown} of ${total}`,
          searchPlaceholder: "Search sessions",
          ariaLabel: "Choose session",
        }),
      );
    });

    const trigger = host.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]');
    await act(async () => {
      trigger?.click();
    });

    const initialItems = document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]');
    expect(initialItems.length).toBe(50);
    expect(document.body.textContent).toContain("Showing 50 of 80");

    // Search for an item beyond the first 50 by description.
    const searchInput = document.body.querySelector<HTMLInputElement>('input[role="searchbox"]');
    expect(searchInput).not.toBeNull();
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setValue?.call(searchInput, "workspace-75");
      searchInput?.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const filteredItems = document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]');
    expect(filteredItems.length).toBe(1);
    expect(filteredItems[0]?.textContent).toContain("Session #75");
    expect(document.body.textContent).not.toContain("Showing 50 of 80");

    await act(async () => {
      filteredItems[0]?.click();
    });
    expect(onChange).toHaveBeenCalledWith("opt-75");
  });
});
