// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopScreenshotDisplay } from "@codexhost/shared-contracts/desktop-screenshot";
import { DesktopDisplayPicker } from "../src/client/DesktopDisplayPicker.tsx";
import { ScreenshotTextBar } from "../src/client/ScreenshotTextBar.tsx";

const displays: readonly DesktopScreenshotDisplay[] = [
  { id: "1", name: "Built-in Retina Display", width: 1512, height: 982, isPrimary: true },
  { id: "2", name: "External Display", width: 2560, height: 1440, isPrimary: false },
];

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const press = (key: string, shiftKey = false): void => {
  act(() => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }),
    );
  });
};

describe("DesktopDisplayPicker", () => {
  it("keeps Tab inside the picker and returns focus to the invoking control after Escape", () => {
    const opener = document.createElement("button");
    opener.textContent = "Desktop screenshot";
    document.body.append(opener);
    opener.focus();
    const onCancel = vi.fn();
    const render = (open: boolean): void => {
      act(() =>
        root.render(
          open
            ? createElement(DesktopDisplayPicker, {
                displays,
                t: (key: string) => key,
                onSelect: () => {},
                onCancel,
              })
            : null,
        ),
      );
    };

    render(true);
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    const options = [...(dialog?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
    const first = options.find((button) => button.textContent?.includes("Built-in"));
    const last = options.at(-1);
    expect(document.activeElement).toBe(first);

    last?.focus();
    press("Tab");
    expect(dialog?.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(options[0]);

    press("Tab", true);
    expect(document.activeElement).toBe(last);

    press("Escape");
    expect(onCancel).toHaveBeenCalledTimes(1);
    render(false);
    expect(document.activeElement).toBe(opener);
  });
});

describe("ScreenshotTextBar", () => {
  it("ends typing 400 ms after blur, cancels on refocus, and ends at once on unmount", () => {
    vi.useFakeTimers();
    const onFocusChange = vi.fn();
    act(() =>
      root.render(
        createElement(ScreenshotTextBar, {
          value: "导出失败",
          placeholder: "text",
          cancelLabel: "cancel",
          confirmLabel: "add",
          onChange: () => {},
          onConfirm: () => {},
          onCancel: () => {},
          onFocusChange,
        }),
      ),
    );
    const input = document.querySelector<HTMLInputElement>("input");
    expect(document.activeElement).toBe(input);
    expect(onFocusChange).toHaveBeenLastCalledWith(true);

    onFocusChange.mockClear();
    act(() => input?.blur());
    expect(onFocusChange).not.toHaveBeenCalledWith(false);
    act(() => vi.advanceTimersByTime(399));
    expect(onFocusChange).not.toHaveBeenCalledWith(false);
    act(() => input?.focus());
    act(() => vi.advanceTimersByTime(400));
    expect(onFocusChange).not.toHaveBeenCalledWith(false);

    act(() => input?.blur());
    act(() => vi.advanceTimersByTime(400));
    expect(onFocusChange).toHaveBeenLastCalledWith(false);

    act(() => input?.focus());
    onFocusChange.mockClear();
    act(() => input?.blur());
    act(() => root.render(null));
    expect(onFocusChange).toHaveBeenCalledWith(false);
    const calls = onFocusChange.mock.calls.length;
    act(() => vi.advanceTimersByTime(400));
    expect(onFocusChange.mock.calls.length).toBe(calls);
  });
});
