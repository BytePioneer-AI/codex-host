// @vitest-environment jsdom

import { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/icons/index.tsx", () => ({
  IconChevronLeftOutlineRegular: () => null,
}));

import {
  PhoneSidebarProvider,
  usePhoneSidebar,
  usePhoneSidebarOpen,
} from "../src/PhoneSidebarView.tsx";

describe("PhoneSidebarProvider context split", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("keeps static usePhoneSidebar consumers from re-rendering when drawer open toggles while updating usePhoneSidebarOpen", () => {
    const target = document.createElement("div");
    const close = vi.fn();
    const enterView = vi.fn(() => () => {});
    let staticRenders = 0;
    let openRenders = 0;
    let latestHandle: ReturnType<typeof usePhoneSidebar> = null;
    let latestOpen = false;

    function StaticConsumer() {
      staticRenders += 1;
      latestHandle = usePhoneSidebar();
      return null;
    }

    function OpenConsumer() {
      openRenders += 1;
      latestOpen = usePhoneSidebarOpen();
      return null;
    }

    const stableChildren = createElement(
      "div",
      null,
      createElement(StaticConsumer),
      createElement(OpenConsumer),
    );

    function Harness({ open }: { open: boolean }) {
      const targetRef = useRef(target);
      return createElement(
        PhoneSidebarProvider,
        {
          target: targetRef.current,
          backLabel: "Back",
          open,
          close,
          closeThen: close,
          enterView,
        },
        stableChildren,
      );
    }

    act(() => {
      root.render(createElement(Harness, { open: false }));
    });
    expect(staticRenders).toBe(1);
    expect(openRenders).toBe(1);
    expect(latestOpen).toBe(false);
    expect(latestHandle?.open).toBe(false);

    act(() => {
      root.render(createElement(Harness, { open: true }));
    });
    expect(staticRenders).toBe(1);
    expect(openRenders).toBe(2);
    expect(latestOpen).toBe(true);
    expect(latestHandle?.open).toBe(true);

    act(() => {
      root.render(createElement(Harness, { open: false }));
    });
    expect(staticRenders).toBe(1);
    expect(openRenders).toBe(3);
    expect(latestOpen).toBe(false);
    expect(latestHandle?.open).toBe(false);
  });
});
