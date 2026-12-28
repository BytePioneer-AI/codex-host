// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { SidebarBrowserCollabTabSummary } from "@codexhost/shared-contracts/sidebar-browser";
import type { BrowserState } from "../src/client/browser/store.ts";
import { SidebarBrowserCollabStore } from "../src/client/collab/collab-store.ts";
import { BrowserTitle, type BrowserTitleProps } from "../src/client/view/BrowserTitle.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeSummary(
  controlMode: SidebarBrowserCollabTabSummary["controlMode"],
  overrides: Partial<SidebarBrowserCollabTabSummary> = {},
): SidebarBrowserCollabTabSummary {
  return {
    tabKey: "collab:session-1:tab1",
    pageInstanceId: "page-1",
    collabTab: true,
    createdByAgent: true,
    boundThreadId: "session-1",
    controlMode,
    title: "Dashboard",
    updatedAt: 100,
    ...overrides,
  };
}

function makeTitleProps(
  collabStore: SidebarBrowserCollabStore,
  options: { readonly title?: string; readonly tabKey?: string } = {},
): BrowserTitleProps {
  const state: BrowserState = { byTab: {} };
  return {
    sessionId: "session-1" as BrowserTitleProps["sessionId"],
    useTabInfo: () => ({
      tab: {
        id: "tab1",
        title: options.title ?? "Browser",
        navigation: { params: options.tabKey === undefined ? {} : { tabKey: options.tabKey } },
      } as BrowserTitleProps["useTabInfo"] extends () => { tab: infer T } ? T : never,
    }),
    useStore: ((selector: (value: BrowserState) => unknown) =>
      selector(state)) as BrowserTitleProps["useStore"],
    collabStore,
  } as BrowserTitleProps;
}

describe("BrowserTitle collaborative tab indicator states", () => {
  let container: HTMLDivElement | undefined;
  let root: Root | undefined;

  afterEach(() => {
    if (root !== undefined) {
      act(() => {
        root?.unmount();
      });
      root = undefined;
    }
    container?.remove();
    container = undefined;
  });

  function renderTitle(props: BrowserTitleProps): HTMLDivElement {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(<BrowserTitle {...props} />);
    });
    return container;
  }

  it("renders plain icon and title without control attribute when idle", () => {
    const collabStore = new SidebarBrowserCollabStore();
    const host = renderTitle(makeTitleProps(collabStore, { title: "Docs" }));

    expect(host.querySelector("[data-sidebar-browser-tab-control]")).toBeNull();
    expect(host.querySelector("[data-activity-matrix]")).toBeNull();
    expect(host.querySelector("[data-sidebar-browser-tab-dot]")).toBeNull();
    expect(host.textContent).toBe("Docs");
  });

  it("renders agent_driving marker with a 3x3 CSS activity matrix and transitions cleanly through user_control to idle", () => {
    const collabStore = new SidebarBrowserCollabStore();
    collabStore.bindTab("tab1", "session-1", "collab:session-1:tab1");
    collabStore.applyServerTabs([makeSummary("agent_driving", { title: "Preview App" })]);

    const host = renderTitle(
      makeTitleProps(collabStore, { title: "Browser", tabKey: "collab:session-1:tab1" }),
    );

    const drivingRoot = host.querySelector<HTMLElement>(
      '[data-sidebar-browser-tab-control="agent_driving"]',
    );
    expect(drivingRoot).not.toBeNull();
    expect(drivingRoot?.textContent).toBe("Preview App");

    const matrix = drivingRoot?.querySelector<HTMLElement>("[data-activity-matrix]");
    expect(matrix).not.toBeNull();
    expect(matrix?.getAttribute("aria-hidden")).toBe("true");
    expect(matrix?.children).toHaveLength(9);
    expect(drivingRoot?.querySelector("[data-sidebar-browser-tab-dot]")).toBeNull();
    expect(drivingRoot?.querySelector("svg")).toBeNull();

    // Transition to manual takeover: matrix yields to globe + calm static dot.
    act(() => {
      collabStore.applyServerTabs([makeSummary("user_control", { title: "Preview App" })]);
    });

    const userRoot = host.querySelector<HTMLElement>(
      '[data-sidebar-browser-tab-control="user_control"]',
    );
    expect(userRoot).not.toBeNull();
    expect(userRoot?.querySelector("[data-activity-matrix]")).toBeNull();
    expect(userRoot?.querySelector('[data-sidebar-browser-tab-dot="user_control"]')).not.toBeNull();
    expect(userRoot?.textContent).toBe("Preview App");

    // Transition back to idle: removes collaborative wrapper and status markers completely.
    act(() => {
      collabStore.applyServerTabs([makeSummary("idle", { title: "Preview App" })]);
    });

    expect(host.querySelector("[data-sidebar-browser-tab-control]")).toBeNull();
    expect(host.querySelector("[data-activity-matrix]")).toBeNull();
    expect(host.querySelector("[data-sidebar-browser-tab-dot]")).toBeNull();
    expect(host.textContent).toBe("Preview App");
  });
});
