// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostExtensionInstallation } from "@codexhost/shared-contracts";
import { usePluginPageSwitch } from "../src/client/use-plugin-page-switch.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Page = HostExtensionInstallation;
const page = (id: string, activationId = "first") =>
  ({ id, activationId, digest: `${id}-${activationId}` }) as Page;

describe("usePluginPageSwitch", () => {
  const notes = page("notes");
  const relay = page("relay");
  let root: Root;
  let current: ReturnType<typeof usePluginPageSwitch>;

  function Harness(props: { selected: Page | null; pages: readonly Page[] }) {
    current = usePluginPageSwitch(props.selected, props.pages);
    return null;
  }
  const show = (selected: Page | null, pages: readonly Page[]) =>
    act(() => root.render(createElement(Harness, { selected, pages })));
  const view = () => [current.shownPage?.id ?? "center", current.pendingPage?.id ?? null];

  beforeEach(() => {
    vi.useFakeTimers();
    root = createRoot(document.createElement("div"));
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
  });

  it.each([
    ["the plugin center", null, notes, [notes], "center"],
    ["a page", relay, notes, [relay, notes], "relay"],
    ["a page the Host has listed again", relay, notes, [{ ...relay }, notes], "relay"],
  ])("keeps %s until the next page has mounted", (_name, shown, selected, pages, held) => {
    show(shown, [relay, notes]);
    show(selected, pages);
    expect(view()).toEqual([held, "notes"]);

    act(() => current.showPage(selected));
    expect(view()).toEqual(["notes", null]);
  });

  it.each([
    ["going back to the plugin center", relay, null, [relay], "center"],
    ["the page has a new activation", relay, page("relay", "2"), [page("relay", "2")], "relay"],
    ["the shown page was disabled", relay, notes, [notes], "notes"],
    ["the shown page was updated", relay, notes, [page("relay", "2"), notes], "notes"],
  ])("switches at once when %s", (_name, shown, selected, pages, next) => {
    show(shown, [relay, notes]);
    show(selected, pages);
    expect(view()).toEqual([next, null]);
    expect(current.shownPage).toBe(selected);
  });

  it("gives up after 500 ms, even if the Host lists the same page again meanwhile", () => {
    show(null, [notes]);
    show(notes, [notes]);
    act(() => vi.advanceTimersByTime(400));
    const listedAgain = { ...notes };
    show(listedAgain, [listedAgain]);
    act(() => vi.advanceTimersByTime(99));
    expect(view()).toEqual(["center", "notes"]);
    act(() => vi.advanceTimersByTime(1));
    expect(view()).toEqual(["notes", null]);
  });

  it("ignores a page that reports in after another one was selected", () => {
    show(relay, [relay, notes]);
    show(notes, [relay, notes]);
    // One batch: the deadline passes, and the slow page left behind finishes mounting right after.
    act(() => {
      vi.advanceTimersByTime(500);
      current.showPage(relay);
    });
    expect(view()).toEqual(["notes", null]);
  });
});
