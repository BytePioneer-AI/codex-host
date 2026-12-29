/**
 * The preview's own state: the pages it has read, and how the reader views them.
 *
 * The `file` resource carries metadata only, so the text is this type's to fetch
 * and keep — page by page, keyed by the 1-based line each page starts at. The
 * view state (scroll offset, wrap, the navigation already answered) must outlive
 * the body: a tab switched away from unmounts its body and must come back where
 * it was rather than re-read or jump to its opening line again. Bucketed by tab
 * id because two tabs of one file scroll independently.
 *
 * A bucket lives as long as its tab record: the face's first read of a tab arms
 * one listener on the owner's `signal` that forgets the bucket when the record
 * ends, and a tab that never read has no bucket to forget.
 */
import type { RemoteFailure } from "@deepseek-ai/dsh-api-remotes/client";
import {
  defineStore,
  getRelayV2HostId,
  scopeRelayV2StorageKey,
  type EngineStoreHandle,
} from "@deepseek-ai/dsh-client-store";
import type { TabId } from "@deepseek-ai/dsh-client-ui-dockkit";
import type { WorkspaceFileText } from "@deepseek-ai/dsh-api-workspace-files/types";
import { sanitizePersistedEditSession, type EditSessionState } from "./edit-state.ts";
import type { DocumentFileBytes } from "./rpc.ts";
import type { DocumentLoadMode } from "./document/registry.ts";
import type { TextPage } from "./text/lines.ts";
import {
  claimViewPersistenceOwnership,
  createDebouncedStorageWriter,
  readPersistedScrollViews,
  removePersistedViewRecord,
  sanitizePersistedScrollView,
  scrollStorageKeyForScope,
  upsertBoundedTabEntry,
  writePersistedScrollViews,
  type PersistedScrollView,
} from "./view-persistence.ts";

export type { TextPage } from "./text/lines.ts";

/** One tab's pages and view. */
export interface TextTabState {
  autoRefresh: boolean;
  resourcesDirty: boolean;
  /** Explicit viewer choice for this tab; absence follows automatic matching. */
  rendererId?: string;
  /** Current display-loading mode; absent before the first read. */
  mode?: DocumentLoadMode;
  /** Implementation owning source loading; absent for ordinary file reads. */
  contentRendererId?: string;
  /** Current content revision, incremented whenever loaded content is discarded. */
  loadRevision: number;
  /** Full byte result used by complete-file renderers. */
  complete?: DocumentFileBytes;
  /** The file version the loaded pages belong to; absent before the first page. */
  version: string | undefined;
  /** Metadata version observed when this tab began its current read generation. */
  observedVersion: string | undefined;
  /** Pages by the 1-based line each starts at. */
  pages: Record<number, TextPage>;
  /** Whether the last loaded page reached the end of the file. */
  eof: boolean;
  /** A page read is in flight. */
  loading: boolean;
  /** Why the last page read failed; cleared by the next page. */
  failure: RemoteFailure | undefined;
  /** Scroll offset of the body, in px. */
  scrollTop: number;
  /** Horizontal scroll offset of the body, in px. */
  scrollLeft: number;
  /** Whether long lines wrap instead of scrolling horizontally; on until the reader turns it off. */
  wrap: boolean;
  /** The `navigation.revision` the body already answered; absent before the first. */
  revision: number | undefined;
}

const EDIT_PERSIST_STORAGE_KEY = "dsh.documentpreview.edits.v1";
const MAX_PERSISTED_EDIT_SESSIONS = 20;

/**
 * Stable identity for one editable document's persisted draft state, scoped by
 * host (Relay V2 or local), session id, and workspace file path.
 */
export function editDocumentKey(sessionId: string, path: string, hostId?: string): string {
  const effectiveHost = hostId ?? getRelayV2HostId() ?? "local";
  return JSON.stringify([effectiveHost, sessionId, path]);
}

function editStorageKeyForScope(scopeKey?: string): string {
  const base = scopeRelayV2StorageKey(EDIT_PERSIST_STORAGE_KEY);
  return scopeKey === undefined ? base : `${base}.${scopeKey}`;
}

function readPersistedEdits(storageKey: string): Record<string, EditSessionState> {
  try {
    if (typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem(storageKey);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const restored: Record<string, EditSessionState> = {};
    for (const [docKey, value] of Object.entries(parsed)) {
      const sanitized = sanitizePersistedEditSession(value);
      if (sanitized !== undefined) restored[docKey] = sanitized;
    }
    return restored;
  } catch {
    return {};
  }
}

function writePersistedEdits(storageKey: string, edits: Record<string, EditSessionState>): void {
  try {
    if (typeof localStorage === "undefined") return;
    const keys = Object.keys(edits);
    if (keys.length === 0) {
      localStorage.removeItem(storageKey);
      return;
    }
    // Trim oldest entries first if storage quota is tight so active drafts survive.
    let start = 0;
    while (start < keys.length) {
      const subset =
        start === 0 ? edits : Object.fromEntries(keys.slice(start).map((k) => [k, edits[k]!]));
      try {
        localStorage.setItem(storageKey, JSON.stringify(subset));
        return;
      } catch {
        start += 1;
      }
    }
  } catch {
    // Ignore non-fatal storage failures (private browsing / disabled storage).
  }
}

function removePersistedEdits(storageKey: string): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.removeItem(storageKey);
  } catch {
    // Ignore storage cleanup errors.
  }
}

/** Every tab's state, keyed by tab id, plus persisted edit sessions and scroll offsets. */
export interface TextState {
  byTab: Record<TabId, TextTabState>;
  edits: Record<string, EditSessionState>;
  /** Persisted per-tab scroll offsets surviving session-scope eviction and reloads. */
  savedScroll: Record<TabId, PersistedScrollView>;
}

/**
 * A tab's state before it reads, scrolls, toggles, or answers anything.
 * @returns the empty bucket.
 */
export function fresh(): TextTabState {
  return {
    autoRefresh: true,
    resourcesDirty: false,
    loadRevision: 0,
    version: undefined,
    observedVersion: undefined,
    pages: {},
    eof: false,
    loading: false,
    failure: undefined,
    scrollTop: 0,
    scrollLeft: 0,
    wrap: true,
    revision: undefined,
  };
}

/** The bucket for one tab, created on first write. */
function bucket(state: TextState, tabId: TabId): TextTabState {
  return (state.byTab[tabId] ??= fresh());
}

/** The preview store's write set; every action names the tab it writes. */
type TextActions = {
  toggledAutoRefresh: (draft: TextState, tabId: TabId) => void;
  resourceChanged: (draft: TextState, tabId: TabId) => void;
  selected: (draft: TextState, tabId: TabId, rendererId: string | undefined) => void;
  loading: (
    draft: TextState,
    tabId: TabId,
    mode?: DocumentLoadMode,
    observedVersion?: string,
    contentRendererId?: string,
  ) => void;
  rendered: (draft: TextState, tabId: TabId, revision: number, version: string) => void;
  rendererFailed: (draft: TextState, tabId: TabId, revision: number) => void;
  complete: (draft: TextState, tabId: TabId, file: DocumentFileBytes) => void;
  page: (draft: TextState, tabId: TabId, page: WorkspaceFileText) => void;
  saved: (draft: TextState, tabId: TabId, text: string, version: string) => void;
  failed: (draft: TextState, tabId: TabId, failure: RemoteFailure) => void;
  reset: (draft: TextState, tabId: TabId) => void;
  scrolled: (
    draft: TextState,
    tabId: TabId,
    scrollTop: number,
    scrollLeft?: number,
    contentId?: string,
  ) => void;
  toggledWrap: (draft: TextState, tabId: TabId) => void;
  navigated: (draft: TextState, tabId: TabId, revision: number) => void;
  setEditSession: (draft: TextState, docKey: string, session: EditSessionState) => void;
  clearEditSession: (draft: TextState, docKey: string) => void;
  forget: (draft: TextState, tabId: TabId) => void;
};

/**
 * Declare the preview's store.
 *
 * Constructed once in apply and shared by the body and the tools registrations,
 * which the slot runtime allows because both are session-scoped.
 * @returns the store handle to declare on both registrations.
 */
export function createTextStore(): EngineStoreHandle<TextState, TextActions> {
  const handle = defineStore({
    init: (): TextState => ({ byTab: {}, edits: {}, savedScroll: {} }),
    actions: {
      toggledAutoRefresh: (d, tabId: TabId) => {
        const state = bucket(d, tabId);
        state.autoRefresh = !state.autoRefresh;
      },
      resourceChanged: (d, tabId: TabId) => {
        bucket(d, tabId).resourcesDirty = true;
      },
      /** @param d - draft. @param tabId - owning tab. @param rendererId - manual choice, or automatic selection. */
      selected: (d, tabId: TabId, rendererId: string | undefined) => {
        if (rendererId === undefined) delete bucket(d, tabId).rendererId;
        else bucket(d, tabId).rendererId = rendererId;
      },
      /**
       * Mark a page read as in flight.
       * @param d - draft state.
       * @param tabId - the tab being drawn.
       * @param mode - selected renderer's loading mode.
       * @param observedVersion - metadata version at read start; later pages retain the initial observation.
       * @param contentRendererId - implementation owning source loading.
       */
      loading: (
        d,
        tabId: TabId,
        mode?: DocumentLoadMode,
        observedVersion?: string,
        contentRendererId?: string,
      ) => {
        const state = bucket(d, tabId);
        if (state.version === undefined && !state.loading) state.observedVersion = observedVersion;
        if (contentRendererId === undefined) delete state.contentRendererId;
        else state.contentRendererId = contentRendererId;
        state.loading = true;
        state.failure = undefined;
        if (mode !== undefined) state.mode = mode;
      },
      /**
       * @param d - draft. @param tabId - owning tab.
       * @param revision - active content revision. @param version - displayed source version.
       */
      rendered: (d, tabId: TabId, revision: number, version: string) => {
        const state = d.byTab[tabId];
        if (state?.mode !== "renderer" || state.loadRevision !== revision) return;
        state.version = version;
        state.loading = false;
      },
      /** @param d - draft. @param tabId - owning tab. @param revision - failed content revision. */
      rendererFailed: (d, tabId: TabId, revision: number) => {
        const state = d.byTab[tabId];
        if (state?.mode !== "renderer" || state.loadRevision !== revision) return;
        state.loading = false;
      },
      /** @param d - draft. @param tabId - owning tab. @param file - complete byte result for this view. */
      complete: (d, tabId: TabId, file: DocumentFileBytes) => {
        const state = bucket(d, tabId);
        state.complete = file;
        state.version = file.version;
        state.eof = true;
        state.loading = false;
        state.failure = undefined;
      },
      /**
       * Keep one page. A page from a newer file version invalidates the pages
       * of the older one, so the body never shows two versions at once.
       * @param d - draft state.
       * @param tabId - the tab being drawn.
       * @param page - the page the Host returned.
       */
      page: (d, tabId: TabId, page: WorkspaceFileText) => {
        const state = bucket(d, tabId);
        if (state.version !== undefined && state.version !== page.version) state.pages = {};
        state.version = page.version;
        state.pages[page.offset] = { text: page.text, lines: page.lines };
        state.eof = page.eof;
        state.loading = false;
        state.failure = undefined;
      },
      /**
       * Commit inline-edited text into the tab bucket so preview renders the
       * newly saved content immediately without flagging a stale-version banner.
       */
      saved: (d, tabId: TabId, text: string, version: string) => {
        const state = bucket(d, tabId);
        state.version = version;
        state.observedVersion = version;
        state.resourcesDirty = false;
        state.loading = false;
        state.failure = undefined;
        if (state.mode === "bytes-complete" && state.complete !== undefined) {
          const encoded = new TextEncoder().encode(text);
          state.complete = {
            ...state.complete,
            version,
            bytes: encoded.byteLength,
            data: encoded,
            eof: true,
          };
          state.eof = true;
          return;
        }
        const previewText = text.replace(/\r\n/g, "\n").replace(/\n$/, "");
        const lines = previewText.length === 0 ? 0 : previewText.split("\n").length;
        state.pages = { 1: { text: previewText, lines } };
        state.eof = true;
      },
      /**
       * Record why a page read failed; the pages already held stay.
       * @param d - draft state.
       * @param tabId - the tab being drawn.
       * @param failure - the settled Remote failure.
       */
      failed: (d, tabId: TabId, failure: RemoteFailure) => {
        const state = bucket(d, tabId);
        state.loading = false;
        state.failure = failure;
      },
      /**
       * Drop every page, keeping the view, for a re-read from the first line.
       * @param d - draft state.
       * @param tabId - the tab being drawn.
       */
      reset: (d, tabId: TabId) => {
        const state = bucket(d, tabId);
        state.resourcesDirty = false;
        state.loadRevision++;
        state.pages = {};
        delete state.complete;
        state.eof = false;
        state.version = undefined;
        state.observedVersion = undefined;
        state.loading = false;
        state.failure = undefined;
      },
      /**
       * Record where one tab's body is scrolled to.
       * @param d - draft state.
       * @param tabId - the tab being drawn.
       * @param scrollTop - vertical scroll offset, in px.
       * @param scrollLeft - horizontal scroll offset, in px.
       * @param contentId - document address owning this scroll offset.
       */
      scrolled: (d, tabId: TabId, scrollTop: number, scrollLeft = 0, contentId?: string) => {
        const state = bucket(d, tabId);
        state.scrollTop = scrollTop;
        state.scrollLeft = scrollLeft;
        const entry = sanitizePersistedScrollView({
          scrollTop,
          scrollLeft,
          ...(contentId !== undefined ? { contentId } : {}),
        });
        upsertBoundedTabEntry(d.savedScroll, tabId, entry);
      },
      /**
       * Switch one tab between wrapped and unwrapped lines.
       * @param d - draft state.
       * @param tabId - the tab being drawn.
       */
      toggledWrap: (d, tabId: TabId) => {
        const state = bucket(d, tabId);
        state.wrap = !state.wrap;
      },
      /**
       * Record that the body answered one navigation, so a remount restores the
       * reader's position instead of jumping again.
       * @param d - draft state.
       * @param tabId - the tab being drawn.
       * @param revision - the `navigation.revision` answered.
       */
      navigated: (d, tabId: TabId, revision: number) => {
        bucket(d, tabId).revision = revision;
      },
      setEditSession: (d, docKey: string, session: EditSessionState) => {
        if (session.mode !== "edit") {
          delete d.edits[docKey];
          return;
        }
        // Re-insert so object key order reflects recency for bounded LRU eviction.
        if (docKey in d.edits) delete d.edits[docKey];
        d.edits[docKey] = session;
        const keys = Object.keys(d.edits);
        if (keys.length > MAX_PERSISTED_EDIT_SESSIONS) {
          for (const staleKey of keys.slice(0, keys.length - MAX_PERSISTED_EDIT_SESSIONS)) {
            delete d.edits[staleKey];
          }
        }
      },
      clearEditSession: (d, docKey: string) => {
        if (docKey in d.edits) delete d.edits[docKey];
      },
      /**
       * Drop one tab's state, for a tab record that is gone.
       * @param d - draft state.
       * @param tabId - the tab that went away.
       */
      forget: (d, tabId: TabId) => {
        const byTab: TextState["byTab"] = {};
        // Keys were written from tab ids; reading them back as ids is exact.
        for (const [id, state] of Object.entries(d.byTab) as [TabId, TextTabState][]) {
          if (id !== tabId) byTab[id] = state;
        }
        d.byTab = byTab;
        if (tabId in d.savedScroll) delete d.savedScroll[tabId];
      },
    },
  });
  return {
    ...handle,
    create(scopeKey?: string) {
      const instance = handle.create(scopeKey);
      const storageKey = editStorageKeyForScope(scopeKey);
      const scrollStorageKey = scrollStorageKeyForScope(scopeKey);
      const ownership = claimViewPersistenceOwnership(scrollStorageKey);
      const restored = readPersistedEdits(storageKey);
      const restoredScroll = readPersistedScrollViews(scrollStorageKey);
      if (Object.keys(restored).length > 0 || Object.keys(restoredScroll).length > 0) {
        instance.store.update((draft) => {
          if (Object.keys(restored).length > 0) draft.edits = restored;
          if (Object.keys(restoredScroll).length > 0) draft.savedScroll = restoredScroll;
        });
      }
      let prevEdits = instance.getSnapshot().edits;
      let prevScroll = instance.getSnapshot().savedScroll;
      const scrollWriter = createDebouncedStorageWriter(() => {
        if (!ownership.isActive()) return;
        writePersistedScrollViews(scrollStorageKey, instance.getSnapshot().savedScroll);
      });
      ownership.bind({
        cancel: () => scrollWriter.cancel(),
        forgetTab: (tabId) => instance.actions.forget(tabId),
      });
      instance.subscribe(() => {
        if (!ownership.isActive()) return;
        const snapshot = instance.getSnapshot();
        if (snapshot.edits !== prevEdits) {
          prevEdits = snapshot.edits;
          writePersistedEdits(storageKey, prevEdits);
        }
        if (snapshot.savedScroll !== prevScroll) {
          const removed = Object.keys(snapshot.savedScroll).length < Object.keys(prevScroll).length;
          prevScroll = snapshot.savedScroll;
          if (removed) scrollWriter.writeNow();
          else scrollWriter.schedule();
        }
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
          scrollWriter.cancel();
          instance.clearPersisted();
          if (!ownership.isActive()) return;
          removePersistedEdits(storageKey);
          removePersistedViewRecord(scrollStorageKey);
        },
      };
    },
  };
}

/** The store handle type both registrations declare. */
export type TextStore = ReturnType<typeof createTextStore>;
