/** Restorable PDF viewing preferences; document objects and canvases remain component-local. */
import { defineStore, type EngineStoreHandle } from "@deepseek-ai/dsh-client-store";
import type { TabId } from "@deepseek-ai/dsh-client-ui-dockkit";
import {
  claimViewPersistenceOwnership,
  createDebouncedStorageWriter,
  pdfStorageKeyForScope,
  readPersistedPdfViews,
  removePersistedViewRecord,
  sanitizePersistedPdfView,
  upsertBoundedTabEntry,
  writePersistedPdfViews,
} from "../view-persistence.ts";
import type { ZoomPreference } from "../zoom/types.ts";

/** One tab's last reading anchor and optional PDF zoom preference. */
export interface PdfView {
  readonly page: number;
  readonly pageOffsetRatio?: number;
  readonly zoom?: ZoomPreference;
  readonly contentId?: string;
}

/** Page state isolated by the owning tab record. */
export interface PdfState {
  byTab: Record<TabId, PdfView>;
}

type PdfActions = {
  page: (
    draft: PdfState,
    tabId: TabId,
    page: number,
    contentId?: string,
    pageOffsetRatio?: number,
  ) => void;
  zoom: (draft: PdfState, tabId: TabId, zoom: ZoomPreference, contentId?: string) => void;
  forget: (draft: PdfState, tabId: TabId) => void;
};

/**
 * Declare the last reading anchor and zoom preference isolated by tab identity.
 * @param storageNamespace - distinct persistence namespace (e.g. `"pdf"` vs `"office-pdf"`).
 * @returns a store declaration instantiated by the document slot for each Session.
 */
export function createPdfStore(storageNamespace = "pdf"): EngineStoreHandle<PdfState, PdfActions> {
  const handle = defineStore({
    init: (): PdfState => ({ byTab: {} }),
    actions: {
      /** @param draft - view state. @param tabId - owning tab. @param page - selected 1-based page. */
      page: (draft, tabId: TabId, page: number, contentId?: string, pageOffsetRatio?: number) => {
        const existing = draft.byTab[tabId];
        const sameContent =
          existing !== undefined &&
          (contentId === undefined ||
            existing.contentId === undefined ||
            existing.contentId === contentId);
        const zoom = sameContent ? existing.zoom : undefined;
        const resolvedContentId = contentId ?? (sameContent ? existing.contentId : undefined);
        const next = sanitizePersistedPdfView({
          page,
          ...(pageOffsetRatio !== undefined ? { pageOffsetRatio } : {}),
          ...(zoom !== undefined ? { zoom } : {}),
          ...(resolvedContentId !== undefined ? { contentId: resolvedContentId } : {}),
        });
        upsertBoundedTabEntry(draft.byTab, tabId, next);
      },
      /** @param draft - view state. @param tabId - owning tab. @param zoom - selected scale multiplier. */
      zoom: (draft, tabId: TabId, zoom: ZoomPreference, contentId?: string) => {
        const existing = draft.byTab[tabId];
        const sameContent =
          existing !== undefined &&
          (contentId === undefined ||
            existing.contentId === undefined ||
            existing.contentId === contentId);
        const page = sameContent ? existing.page : 1;
        const pageOffsetRatio = sameContent ? existing.pageOffsetRatio : undefined;
        const resolvedContentId = contentId ?? (sameContent ? existing.contentId : undefined);
        const next = sanitizePersistedPdfView({
          page,
          ...(pageOffsetRatio !== undefined ? { pageOffsetRatio } : {}),
          zoom,
          ...(resolvedContentId !== undefined ? { contentId: resolvedContentId } : {}),
        });
        upsertBoundedTabEntry(draft.byTab, tabId, next);
      },
      /** @param draft - view state. @param tabId - closed tab whose preferences are discarded. */
      forget: (draft, tabId: TabId) => {
        const remaining: PdfState["byTab"] = {};
        for (const [id, view] of Object.entries(draft.byTab) as [TabId, PdfView][]) {
          if (id !== tabId) remaining[id] = view;
        }
        draft.byTab = remaining;
      },
    },
  });
  return {
    ...handle,
    create(scopeKey?: string) {
      const instance = handle.create(scopeKey);
      const storageKey = pdfStorageKeyForScope(storageNamespace, scopeKey);
      const ownership = claimViewPersistenceOwnership(storageKey);
      const restored = readPersistedPdfViews(storageKey);
      if (Object.keys(restored).length > 0) {
        instance.store.update((draft) => {
          draft.byTab = restored;
        });
      }
      let prevByTab = instance.getSnapshot().byTab;
      const writer = createDebouncedStorageWriter(() => {
        if (!ownership.isActive()) return;
        writePersistedPdfViews(storageKey, instance.getSnapshot().byTab);
      });
      ownership.bind({
        cancel: () => writer.cancel(),
        forgetTab: (tabId) => instance.actions.forget(tabId),
      });
      instance.subscribe(() => {
        if (!ownership.isActive()) return;
        const nextByTab = instance.getSnapshot().byTab;
        if (nextByTab === prevByTab) return;
        const removed = Object.keys(nextByTab).length < Object.keys(prevByTab).length;
        prevByTab = nextByTab;
        if (removed) writer.writeNow();
        else writer.schedule();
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
          writer.cancel();
          instance.clearPersisted();
          if (!ownership.isActive()) return;
          removePersistedViewRecord(storageKey);
        },
      };
    },
  };
}

/** Store declaration used by the PDF body registration. */
export type PdfStore = ReturnType<typeof createPdfStore>;
