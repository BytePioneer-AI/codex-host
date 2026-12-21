import type { HostExtensionInstallation } from "@codexhost/shared-contracts";
import { createSnapshotStore, scopeRelayV2StorageKey } from "@deepseek-ai/dsh-client-store";
import type { MainPanelId } from "@deepseek-ai/dsh-client-ui-layout/client";
import { subscribeHostExtensionEvents } from "./host-extensions-events.ts";
import { hasHostCatalogUpdate } from "./host-extension-update-check.ts";
import {
  hostExtensionsApi,
  isHostExtensionAuthDisabledError,
} from "./web-native-extension-management-api.ts";

export const PLUGINS_PANEL_ID = "codexhost-plugins" as MainPanelId;

const PAGE_STORAGE_KEY = "codexhost.web.pluginPage";

function readSelectedPageId(): string | null {
  try {
    return sessionStorage.getItem(scopeRelayV2StorageKey(PAGE_STORAGE_KEY));
  } catch {
    return null;
  }
}

function saveSelectedPageId(id: string | null): void {
  try {
    const key = scopeRelayV2StorageKey(PAGE_STORAGE_KEY);
    if (id === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, id);
  } catch {
    // Plugin navigation remains available when browser storage is restricted.
  }
}

interface PluginNavigationState {
  pages: readonly HostExtensionInstallation[];
  selectedPage: HostExtensionInstallation | null;
  hasUpdates: boolean;
}

/** Tracks available page activations, update availability, and selection in the Plugins workspace. */
export function createPluginsNavigation(doc: Document, selectPanel: () => void) {
  let selectedPageId = readSelectedPageId();
  const store = createSnapshotStore<PluginNavigationState>({
    pages: [],
    selectedPage: null,
    hasUpdates: false,
  });
  let request: AbortController | undefined;
  let updateRequest: AbortController | undefined;
  let revision: number | undefined;

  const setHasUpdates = (hasUpdates: boolean) => {
    const current = store.getSnapshot();
    if (current.hasUpdates !== hasUpdates) {
      store.set({ ...current, hasUpdates });
    }
  };

  // Nonzero while a Host snapshot, not the user, sets the selection: restoring
  // the page selected before a reload, or leaving a page that was disabled.
  let reconcilingDepth = 0;
  const reconcile = (pages: readonly HostExtensionInstallation[]) => {
    const { hasUpdates } = store.getSnapshot();
    const selectedPage = pages.find((page) => page.id === selectedPageId) ?? null;
    selectedPageId = selectedPage?.id ?? null;
    saveSelectedPageId(selectedPageId);
    reconcilingDepth += 1;
    try {
      store.set({
        pages,
        selectedPage,
        hasUpdates,
      });
    } finally {
      reconcilingDepth -= 1;
    }
  };

  const checkUpdates = async (): Promise<void> => {
    updateRequest?.abort();
    const controller = new AbortController();
    updateRequest = controller;
    try {
      const [list, catalog] = await Promise.all([
        hostExtensionsApi.list(controller.signal),
        hostExtensionsApi.catalog({ forceRefresh: false }, controller.signal),
      ]);
      if (controller.signal.aborted) return;
      const catalogById = new Map(catalog.extensions.map((entry) => [entry.id, entry]));
      const hasUpdates = list.extensions.some((item) =>
        hasHostCatalogUpdate(item, catalogById.get(item.id)),
      );
      setHasUpdates(hasUpdates);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (isHostExtensionAuthDisabledError(error)) {
        setHasUpdates(false);
      }
    }
  };

  const sync = async (): Promise<void> => {
    request?.abort();
    const controller = new AbortController();
    request = controller;
    void checkUpdates();
    try {
      const snapshot = await hostExtensionsApi.snapshot(controller.signal);
      if (controller.signal.aborted) return;
      revision = snapshot.revision;
      // Snapshots contain only enabled, valid activations.
      reconcile(snapshot.extensions.filter(({ manifest }) => manifest.page !== undefined));
    } catch (error) {
      if (controller.signal.aborted) return;
      // Preserve the current page across transient transport failures.
      if (isHostExtensionAuthDisabledError(error)) {
        revision = undefined;
        reconcile([]);
        setHasUpdates(false);
      }
    }
  };

  const unsubscribe = subscribeHostExtensionEvents({
    document: doc,
    onExtensionsChanged: (nextRevision) => {
      if (nextRevision !== revision) void sync();
    },
    onReconnect: sync,
  });
  void sync();

  const selectPage = (page: HostExtensionInstallation | null) => {
    selectedPageId = page?.id ?? null;
    saveSelectedPageId(selectedPageId);
    const { pages, selectedPage, hasUpdates } = store.getSnapshot();
    if (page === null) {
      if (selectedPage !== null) store.set({ pages, selectedPage: null, hasUpdates });
      return;
    }
    const existing = pages.find(({ id }) => id === page.id);
    if (existing?.activationId === page.activationId && existing.digest === page.digest) {
      if (selectedPage !== existing) store.set({ pages, selectedPage: existing, hasUpdates });
      return;
    }
    // A card may observe a new activation before the snapshot. Give the opened
    // page a tab immediately, then reconcile against the next Host snapshot.
    const next =
      existing === undefined
        ? [...pages, page]
        : pages.map((entry) => (entry === existing ? page : entry));
    store.set({ pages: next, selectedPage: page, hasUpdates });
    void sync();
  };

  return {
    store,
    get reconciling() {
      return reconcilingDepth > 0;
    },
    selectPage,
    setHasUpdates,
    open: (page: HostExtensionInstallation | null = null) => {
      selectPanel();
      selectPage(page);
    },
    dispose: () => {
      unsubscribe();
      request?.abort();
      updateRequest?.abort();
    },
  };
}

export type PluginsNavigation = ReturnType<typeof createPluginsNavigation>;
