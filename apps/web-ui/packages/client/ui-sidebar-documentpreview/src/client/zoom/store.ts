/** Tab-local zoom preferences for renderers without additional view state. */
import { defineStore, type EngineStoreHandle } from "@deepseek-ai/dsh-client-store";
import type { TabId } from "@deepseek-ai/dsh-client-ui-dockkit";
import {
  claimViewPersistenceOwnership,
  readPersistedZoomViews,
  removePersistedViewRecord,
  sanitizePersistedZoomView,
  upsertBoundedTabEntry,
  writePersistedZoomViews,
  zoomStorageKeyForScope,
  type PersistedZoomView,
} from "../view-persistence.ts";
import { FIT_WIDTH, type ZoomPreference } from "./types.ts";

/** Tab-lifetime callback supplied by a zoomable renderer registration. */
export interface ZoomInjected {
  /** @param tabId - owning tab. @param signal - complete tab-record lifetime. */
  readonly retainTab: (tabId: TabId, signal: AbortSignal) => void;
}

/** Zoom state isolated by the owning tab record. */
export interface ZoomState {
  byTab: Record<TabId, ZoomPreference>;
  /** Optional document identity matching each tab's zoom entry. */
  contentIds: Record<TabId, string>;
}

type ZoomActions = {
  zoom: (draft: ZoomState, tabId: TabId, preference: ZoomPreference, contentId?: string) => void;
  forget: (draft: ZoomState, tabId: TabId) => void;
};

/**
 * Create tab-local zoom state for a document renderer registration.
 * @returns a store declaration retaining zoom until its tab closes.
 */
export function createZoomStore(): EngineStoreHandle<ZoomState, ZoomActions> {
  const handle = defineStore({
    init: (): ZoomState => ({ byTab: {}, contentIds: {} }),
    actions: {
      zoom: (draft, tabId: TabId, preference: ZoomPreference, contentId?: string) => {
        const sanitized = sanitizePersistedZoomView({
          zoom: preference,
          ...(contentId !== undefined ? { contentId } : {}),
        });
        upsertBoundedTabEntry(draft.byTab, tabId, sanitized?.zoom);
        if (sanitized?.contentId !== undefined) draft.contentIds[tabId] = sanitized.contentId;
        else delete draft.contentIds[tabId];
        // Keep contentIds strictly synchronized after bounded LRU eviction.
        for (const id of Object.keys(draft.contentIds) as TabId[]) {
          if (!(id in draft.byTab)) delete draft.contentIds[id];
        }
      },
      forget: (draft, tabId: TabId) => {
        const { [tabId]: _closed, ...remaining } = draft.byTab;
        draft.byTab = remaining;
        delete draft.contentIds[tabId];
      },
    },
  });
  return {
    ...handle,
    create(scopeKey?: string) {
      const instance = handle.create(scopeKey);
      const storageKey = zoomStorageKeyForScope(scopeKey);
      const ownership = claimViewPersistenceOwnership(storageKey);
      const restored = readPersistedZoomViews(storageKey);
      if (Object.keys(restored).length > 0) {
        instance.store.update((draft) => {
          for (const [tabId, entry] of Object.entries(restored) as [TabId, PersistedZoomView][]) {
            draft.byTab[tabId] = entry.zoom;
            if (entry.contentId !== undefined) draft.contentIds[tabId] = entry.contentId;
          }
        });
      }
      ownership.bind({
        forgetTab: (tabId) => instance.actions.forget(tabId),
      });
      let prevByTab = instance.getSnapshot().byTab;
      let prevContentIds = instance.getSnapshot().contentIds;
      instance.subscribe(() => {
        if (!ownership.isActive()) return;
        const snapshot = instance.getSnapshot();
        if (snapshot.byTab === prevByTab && snapshot.contentIds === prevContentIds) return;
        prevByTab = snapshot.byTab;
        prevContentIds = snapshot.contentIds;
        const persisted: Record<TabId, PersistedZoomView> = {};
        for (const [tabId, zoom] of Object.entries(snapshot.byTab) as [TabId, ZoomPreference][]) {
          const contentId = snapshot.contentIds[tabId];
          persisted[tabId] = { zoom, ...(contentId !== undefined ? { contentId } : {}) };
        }
        writePersistedZoomViews(storageKey, persisted);
      });
      return {
        ...instance,
        actions: {
          ...instance.actions,
          forget: (tabId: TabId) => {
            if (ownership.isActive()) instance.actions.forget(tabId);
            else ownership.forwardForget(tabId);
          },
        },
        clearPersisted: () => {
          instance.clearPersisted();
          if (!ownership.isActive()) return;
          removePersistedViewRecord(storageKey);
        },
      };
    },
  };
}

/** Default zoom value for a tab without retained state. */
export const DEFAULT_ZOOM = FIT_WIDTH;

/** Store declaration used by image previews. */
export type ZoomStore = ReturnType<typeof createZoomStore>;
