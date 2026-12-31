/** Persisted Browser tab snapshots shared by the body and title slots. */
import { defineStore, type EngineStoreHandle } from "@deepseek-ai/dsh-client-store";
import type { TabId } from "@deepseek-ai/dsh-client-ui-dockkit";
import type { BrowserTabState } from "./BrowserPersistence.ts";

/** All Browser tabs in one Session-scoped store. */
export interface BrowserState {
  byTab: Record<TabId, BrowserTabState>;
  /** Per-tab viewport setting overrides; absent tabs follow the Host default viewport. */
  viewportByTab?: Record<TabId, string>;
}

type BrowserActions = {
  replace: (draft: BrowserState, tabId: TabId, state: BrowserTabState) => void;
  forget: (draft: BrowserState, tabId: TabId) => void;
  setViewport: (draft: BrowserState, tabId: TabId, value: string | undefined) => void;
};

/** Persisted storage key prefix for per-session Browser tab snapshots. */
export const BROWSER_STORE_PERSIST_KEY = "dsh.sidebar-browser.v1";

/**
 * Declare the Session-scoped Browser persistence store.
 * @returns a fresh store handle for Slot registration.
 */
export function createBrowserStore(): EngineStoreHandle<BrowserState, BrowserActions> {
  return defineStore({
    init: (): BrowserState => ({ byTab: {}, viewportByTab: {} }),
    persist: BROWSER_STORE_PERSIST_KEY,
    actions: {
      replace: (draft, tabId: TabId, state: BrowserTabState) => {
        draft.byTab[tabId] = state;
      },
      forget: (draft, tabId: TabId) => {
        const byTab: BrowserState["byTab"] = {};
        for (const [id, state] of Object.entries(draft.byTab) as [TabId, BrowserTabState][]) {
          if (id !== tabId) byTab[id] = state;
        }
        draft.byTab = byTab;
        if (draft.viewportByTab !== undefined && tabId in draft.viewportByTab) {
          const viewportByTab: Record<TabId, string> = {};
          for (const [id, value] of Object.entries(draft.viewportByTab) as [TabId, string][]) {
            if (id !== tabId) viewportByTab[id] = value;
          }
          draft.viewportByTab = viewportByTab;
        }
      },
      setViewport: (draft, tabId: TabId, value: string | undefined) => {
        const next: Record<TabId, string> = { ...(draft.viewportByTab ?? {}) };
        if (value === undefined) delete next[tabId];
        else next[tabId] = value;
        draft.viewportByTab = next;
      },
    },
  });
}

/** Browser store handle shared by body and title registrations. */
export type BrowserStore = ReturnType<typeof createBrowserStore>;
