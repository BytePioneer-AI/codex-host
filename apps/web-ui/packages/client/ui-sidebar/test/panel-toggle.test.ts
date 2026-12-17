// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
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
      useHiddenEntries: <T>(sel: (entries: ReadonlySet<string>) => T) => sel(hidden),
      useShortcuts: <T>(sel: (rows: readonly never[]) => T) => sel([]),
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
});
