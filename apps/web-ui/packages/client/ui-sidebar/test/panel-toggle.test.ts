// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PhoneSidebarProvider } from "@deepseek-ai/dsh-client-ui-primitives";
import type { MainPanelId, PanelInfo } from "@deepseek-ai/dsh-client-ui-layout/client";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import type { SidebarNavigationEntry, SidebarPanelMetadata } from "../src/client/contract/slots.ts";
import { SidebarRoot } from "../src/client/SidebarRoot.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let activeRoot: Root | null = null;
let activeHost: HTMLDivElement | null = null;

afterEach(() => {
  if (activeRoot !== null) {
    const root = activeRoot;
    activeRoot = null;
    act(() => {
      root.unmount();
    });
  }
  activeHost?.remove();
  activeHost = null;
  vi.restoreAllMocks();
});

describe("SidebarRoot PanelRow toggle", () => {
  const useWorkspaces: Parameters<typeof SidebarRoot>[0]["useWorkspaces"] = (select) =>
    select({
      items: [],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      state: "idle",
      phase: "ready",
      error: null,
    });

  it("selects an inactive panel and collapses back to conversation on re-click", () => {
    const importPanelId = "codexhost-import" as MainPanelId;
    let activePanelId: MainPanelId | null = null;
    const selectPanel = vi.fn((id: MainPanelId | null) => {
      activePanelId = id;
    });
    const panels: readonly SidebarPanelMetadata[] = [
      { id: importPanelId, order: 10, label: "Import sessions" },
    ];
    const emptyActions: readonly SidebarNavigationEntry[] = [];
    const hidden = new Set<string>();

    const makeProps = () => ({
      collapsed: false,
      width: 260,
      startSession: vi.fn(),
      toggleSidebar: vi.fn(),
      selectPanel,
      toggleHiddenEntry: vi.fn(),
      usePanels: <T>(sel: (rows: readonly SidebarPanelMetadata[]) => T) => sel(panels),
      usePrimaryActions: <T>(sel: (rows: readonly SidebarNavigationEntry[]) => T) =>
        sel(emptyActions),
      useWorkspaces,
      useEntryOrder: <T>(sel: (order: readonly string[]) => T) => sel([]),
      useHiddenEntries: <T>(sel: (entries: ReadonlySet<string>) => T) => sel(hidden),
      useShortcuts: <T>(sel: (rows: readonly never[]) => T) => sel([]),
      goBack: vi.fn(),
      goForward: vi.fn(),
      useNavigationHistory: <T>(sel: (state: { canGoBack: boolean; canGoForward: boolean }) => T) =>
        sel({ canGoBack: false, canGoForward: false }),
      usePanelInfo: <T>(sel: (info: PanelInfo) => T) => sel({ activePanelId }),
      t: ((key: string) => key) as unknown as TranslateNS<"sidebar">,
      renderSlot: () => null,
    });

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    activeHost = host;
    activeRoot = root;

    act(() => {
      root.render(createElement(SidebarRoot, makeProps()));
    });
    const importBtn = () =>
      host.querySelector<HTMLButtonElement>(`[data-sidebar-entry="${importPanelId}"]`);

    act(() => {
      importBtn()?.click();
    });
    expect(selectPanel).toHaveBeenLastCalledWith(importPanelId);

    act(() => {
      root.render(createElement(SidebarRoot, makeProps()));
    });
    act(() => {
      importBtn()?.click();
    });
    expect(selectPanel).toHaveBeenLastCalledWith(null);
  });

  it("closes the phone sidebar drawer before toggling panels or primary actions", () => {
    const importPanelId = "codexhost-import" as MainPanelId;
    const pluginsActionId = "codexhost-plugins";
    const callOrder: string[] = [];
    let activePanelId: MainPanelId | null = null;
    const startSession = vi.fn(() => {
      callOrder.push("startSession");
    });
    const closePhoneSidebar = vi.fn(() => {
      callOrder.push("phoneSidebar.close");
    });
    const selectPanel = vi.fn((id: MainPanelId | null) => {
      callOrder.push(`selectPanel:${id ?? "null"}`);
      activePanelId = id;
    });
    const primaryClick = vi.fn(() => {
      callOrder.push("primaryAction.click");
      activePanelId = activePanelId === null ? (pluginsActionId as MainPanelId) : null;
    });
    const panels: readonly SidebarPanelMetadata[] = [
      { id: importPanelId, order: 10, label: "Import sessions" },
    ];
    const primaryActions: readonly SidebarNavigationEntry[] = [
      { id: pluginsActionId, order: 20, label: "Plugins" },
    ];
    const hidden = new Set<string>();
    const phoneTarget = document.createElement("div");

    const makeTree = () =>
      createElement(
        PhoneSidebarProvider,
        {
          target: phoneTarget,
          backLabel: "Back",
          open: true,
          close: closePhoneSidebar,
          closeThen: (work: () => void) => {
            callOrder.push("phoneSidebar.closeThen");
            closePhoneSidebar();
            work();
          },
          enterView: () => () => {},
        },
        createElement(SidebarRoot, {
          collapsed: false,
          width: 260,
          startSession,
          toggleSidebar: vi.fn(),
          selectPanel,
          toggleHiddenEntry: vi.fn(),
          usePanels: <T>(sel: (rows: readonly SidebarPanelMetadata[]) => T) => sel(panels),
          usePrimaryActions: <T>(sel: (rows: readonly SidebarNavigationEntry[]) => T) =>
            sel(primaryActions),
          useWorkspaces,
          useEntryOrder: <T>(sel: (order: readonly string[]) => T) => sel([]),
          useHiddenEntries: <T>(sel: (entries: ReadonlySet<string>) => T) => sel(hidden),
          useShortcuts: <T>(sel: (rows: readonly never[]) => T) => sel([]),
          goBack: vi.fn(),
          goForward: vi.fn(),
          useNavigationHistory: <T>(
            sel: (state: { canGoBack: boolean; canGoForward: boolean }) => T,
          ) => sel({ canGoBack: false, canGoForward: false }),
          usePanelInfo: <T>(sel: (info: PanelInfo) => T) => sel({ activePanelId }),
          t: ((key: string) => key) as unknown as TranslateNS<"sidebar">,
          renderSlot: ((name: string, props: Record<string, unknown>) => {
            if (name === "sidebar.primary.action") {
              const renderAction = props.renderAction as (face: {
                label: string;
                icon: null;
                onClick: () => void;
                active: boolean;
              }) => unknown;
              return renderAction({
                label: "Plugins",
                icon: null,
                onClick: primaryClick,
                active: activePanelId === (pluginsActionId as MainPanelId),
              });
            }
            return null;
          }) as unknown as Parameters<typeof SidebarRoot>[0]["renderSlot"],
        }),
      );

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    activeHost = host;
    activeRoot = root;

    act(() => {
      root.render(makeTree());
    });
    const entry = (id: string) =>
      host.querySelector<HTMLButtonElement>(`[data-sidebar-entry="${id}"]`);

    // Open and then close PanelRow on phone.
    act(() => {
      entry(importPanelId)?.click();
    });
    act(() => {
      root.render(makeTree());
    });
    act(() => {
      entry(importPanelId)?.click();
    });
    expect(closePhoneSidebar).toHaveBeenCalledTimes(2);
    expect(callOrder.slice(0, 6)).toEqual([
      "phoneSidebar.closeThen",
      "phoneSidebar.close",
      `selectPanel:${importPanelId}`,
      "phoneSidebar.closeThen",
      "phoneSidebar.close",
      "selectPanel:null",
    ]);

    // Open and then close sidebar.primary.action on phone.
    act(() => {
      root.render(makeTree());
    });
    act(() => {
      entry(pluginsActionId)?.click();
    });
    act(() => {
      root.render(makeTree());
    });
    act(() => {
      entry(pluginsActionId)?.click();
    });
    expect(closePhoneSidebar).toHaveBeenCalledTimes(4);
    expect(callOrder.slice(6, 12)).toEqual([
      "phoneSidebar.closeThen",
      "phoneSidebar.close",
      "primaryAction.click",
      "phoneSidebar.closeThen",
      "phoneSidebar.close",
      "primaryAction.click",
    ]);

    const newSessionButtons = [
      ...host.querySelectorAll<HTMLButtonElement>('button[aria-label="session.new.label"]'),
    ];
    expect(newSessionButtons).toHaveLength(2);
    act(() => {
      for (const button of newSessionButtons) button.click();
    });
    expect(callOrder.slice(12)).toEqual([
      "phoneSidebar.closeThen",
      "phoneSidebar.close",
      "startSession",
      "phoneSidebar.closeThen",
      "phoneSidebar.close",
      "startSession",
    ]);
    expect(startSession).toHaveBeenCalledTimes(2);
    expect(closePhoneSidebar).toHaveBeenCalledTimes(6);
  });
});
