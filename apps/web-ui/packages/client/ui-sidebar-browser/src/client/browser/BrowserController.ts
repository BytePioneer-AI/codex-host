/** Carrier-independent tab commands and renderer-facing state. */
import {
  createSnapshotStore,
  type BoundActions,
  type SnapshotStore,
} from "@deepseek-ai/dsh-client-store";
import type { TabId } from "@deepseek-ai/dsh-client-ui-dockkit";
import type { HostObservable } from "@deepseek-ai/dsh-client-ui-slots";
import type { BrowserElementAnnotation } from "@codexhost/shared-contracts/browser-annotation";
import type { SidebarBrowserTakeoverReason } from "@codexhost/shared-contracts/sidebar-browser";
import type { BrowserFrameState } from "./BrowserFrame.ts";
import type { BrowserOpenTabRequest, BrowserPage, BrowserPageFactory } from "./BrowserPage.ts";
import { currentBrowserTarget, type BrowserTabState } from "./BrowserPersistence.ts";
import type { BrowserStore } from "./store.ts";
import {
  parseBrowserAddress,
  type BrowserAddressFailure,
  type BrowserAddressResult,
  type BrowserTarget,
} from "./url.ts";
import type { BrowserAddressOpening, BrowserSearchEngine } from "../../browser-settings.ts";
import type { BrowserResolvedViewport } from "../../browser-viewport.ts";

/** Live Sidebar Browser preferences, read when each address-bar entry is handled. */
export interface BrowserPreferences {
  /** Engine for address-bar text that names no host. */
  readonly searchEngine: () => BrowserSearchEngine;
  /** Destination for address-bar entries. */
  readonly addressOpening: () => BrowserAddressOpening;
  /** Open a URL in the viewer's default browser. */
  readonly openExternal: (url: string) => void;
}

/** Live tab state; navigation comes from its provider and draft validation stays local. */
export interface BrowserControllerState {
  readonly frame: BrowserFrameState;
  /** Saved address offered for explicit restoration before any page has been requested. */
  readonly restoreTarget: BrowserTarget | undefined;
  /** Uncommitted address-bar input persisted across React view unmount/remount. */
  readonly addressDraft: string | undefined;
  readonly addressFailure: BrowserAddressFailure | undefined;
  readonly addressRevision: number;
}

/** Construction inputs for one tab occurrence. */
export interface BrowserControllerOptions {
  readonly tabId: TabId;
  readonly signal: AbortSignal;
  readonly initial: BrowserTabState | undefined;
  readonly actions: BoundActions<BrowserStore>;
  readonly createPage: BrowserPageFactory;
  readonly openTab: (request: BrowserOpenTabRequest) => void;
  readonly closeTab?: () => void;
  readonly preferences: BrowserPreferences;
  readonly remoteTabKey?: string;
  readonly collabTab?: boolean;
  readonly createdByAgent?: boolean;
  readonly attachOnly?: boolean;
  readonly initialDisplayUrl?: string;
  readonly onElementAnnotated?: (annotation: BrowserElementAnnotation) => void;
  readonly viewport?: BrowserResolvedViewport;
}

function sameResolvedViewport(a: BrowserResolvedViewport, b: BrowserResolvedViewport): boolean {
  if (a.kind !== b.kind) return false;
  return (
    a.kind === "adaptive" || (b.kind === "fixed" && a.width === b.width && a.height === b.height)
  );
}

/** Owns input validation and page lifetime without inspecting the carrier type. */
export class BrowserController implements HostObservable<BrowserControllerState> {
  private readonly page: BrowserPage;
  private readonly store: SnapshotStore<BrowserControllerState>;
  private readonly unsubscribe: () => void;
  private actions: BoundActions<BrowserStore>;
  private checkpoint: BrowserTabState | undefined;
  private viewport: BrowserResolvedViewport;
  private started = false;
  private disposed = false;
  private disposal: Promise<void> | undefined;
  private readonly abort = (): void => {
    void this.dispose();
  };

  /** @param options - identity, persistence, page factory and source-tab navigation. */
  constructor(private readonly options: BrowserControllerOptions) {
    this.actions = options.actions;
    this.checkpoint = options.initial;
    this.viewport = options.viewport ?? { kind: "adaptive" };
    this.page = options.createPage({
      tabId: options.tabId,
      initial: options.initial,
      ...(options.remoteTabKey === undefined ? {} : { remoteTabKey: options.remoteTabKey }),
      ...(options.collabTab === undefined ? {} : { collabTab: options.collabTab }),
      ...(options.createdByAgent === undefined ? {} : { createdByAgent: options.createdByAgent }),
      ...(options.attachOnly === undefined ? {} : { attachOnly: options.attachOnly }),
      ...(options.initialDisplayUrl === undefined
        ? {}
        : { initialDisplayUrl: options.initialDisplayUrl }),
      ...(options.onElementAnnotated === undefined
        ? {}
        : { onElementAnnotated: options.onElementAnnotated }),
      persist: (state) => {
        if (this.disposed) return;
        const createdByAgent = state.createdByAgent ?? options.createdByAgent;
        const attachOnly = options.attachOnly === true || state.attachOnly === true;
        const enriched: BrowserTabState = {
          ...state,
          ...(options.collabTab === true || state.collabTab === true ? { collabTab: true } : {}),
          ...(attachOnly ? { attachOnly: true } : {}),
          ...(options.remoteTabKey !== undefined
            ? { remoteTabKey: options.remoteTabKey }
            : state.remoteTabKey !== undefined
              ? { remoteTabKey: state.remoteTabKey }
              : {}),
          ...(createdByAgent === undefined ? {} : { createdByAgent }),
        };
        this.checkpoint = enriched;
        this.actions.replace(options.tabId, enriched);
      },
      openRequested: (request) => {
        if (this.disposed) return;
        if (typeof request === "string") {
          const result = this.parse(request);
          if (!result.ok) {
            this.addressFailed(result.reason);
            return;
          }
          options.openTab({ url: result.target.url });
          return;
        }
        if (request.attachOnly === true && request.tabKey !== undefined) {
          const parsedUrl =
            request.url !== undefined && request.url !== "" && request.url !== "about:blank"
              ? this.parse(request.url)
              : undefined;
          options.openTab({
            tabKey: request.tabKey,
            attachOnly: true,
            ...(request.collabTab === undefined ? {} : { collabTab: request.collabTab }),
            ...(request.createdByAgent === undefined
              ? {}
              : { createdByAgent: request.createdByAgent }),
            ...(parsedUrl?.ok ? { url: parsedUrl.target.url } : {}),
          });
          return;
        }
        if (request.url === undefined) return;
        const result = this.parse(request.url);
        if (!result.ok) {
          this.addressFailed(result.reason);
          return;
        }
        options.openTab({
          url: result.target.url,
          ...(request.tabKey === undefined ? {} : { tabKey: request.tabKey }),
          ...(request.collabTab === undefined ? {} : { collabTab: request.collabTab }),
          ...(request.createdByAgent === undefined
            ? {}
            : { createdByAgent: request.createdByAgent }),
        });
      },
      closeRequested: () => {
        if (this.disposed) return;
        options.closeTab?.();
      },
    });
    this.page.presentation.setViewport?.(this.viewport);
    const initialFrame = this.page.frame.getSnapshot();
    if (
      this.checkpoint === undefined &&
      (options.collabTab === true || options.remoteTabKey !== undefined)
    ) {
      this.checkpoint = {
        entries: initialFrame.target === undefined ? [] : [initialFrame.target],
        index: initialFrame.target === undefined ? -1 : 0,
        request: undefined,
        navigation:
          initialFrame.target === undefined
            ? { status: "empty" }
            : { status: "known", revision: 0 },
        failure: undefined,
        ...(options.collabTab === true ? { collabTab: true } : {}),
        ...(options.attachOnly === true ? { attachOnly: true } : {}),
        ...(options.remoteTabKey === undefined ? {} : { remoteTabKey: options.remoteTabKey }),
        ...(options.createdByAgent === undefined ? {} : { createdByAgent: options.createdByAgent }),
      };
    }
    this.store = createSnapshotStore({
      frame: initialFrame,
      restoreTarget:
        options.attachOnly === true || initialFrame.target !== undefined
          ? undefined
          : currentBrowserTarget(this.checkpoint),
      addressDraft: undefined,
      addressFailure: undefined,
      addressRevision: 0,
    });
    this.unsubscribe = this.page.frame.subscribe(() => {
      if (this.disposed) return;
      const current = this.store.getSnapshot();
      const frame = this.page.frame.getSnapshot();
      const changed = frame.target?.url !== current.frame.target?.url;
      this.store.set({
        frame,
        restoreTarget:
          options.attachOnly === true || frame.target !== undefined
            ? undefined
            : currentBrowserTarget(this.checkpoint),
        addressDraft: changed ? undefined : current.addressDraft,
        addressFailure: changed ? undefined : current.addressFailure,
        addressRevision: current.addressRevision + Number(changed),
      });
    });
    options.signal.addEventListener("abort", this.abort, { once: true });
  }

  /** @returns immutable state for the common toolbar. */
  getSnapshot = (): BrowserControllerState => this.store.getSnapshot();
  /** @param listener - state invalidation. @returns unsubscribe callback. */
  subscribe = (listener: () => void): (() => void) => this.store.subscribe(listener);

  /**
   * Attach the page without transferring ownership of its tab occurrence.
   * @param viewportId - mounted content container.
   * @returns physical attachment cleanup only.
   */
  mount(viewportId: string): () => void {
    this.publishSaved();
    return this.page.presentation.mount(viewportId);
  }

  /** Change the logical viewport immediately without recreating the page. */
  setViewport(viewport: BrowserResolvedViewport): void {
    if (this.disposed || sameResolvedViewport(this.viewport, viewport)) return;
    this.viewport = viewport;
    this.page.presentation.setViewport?.(viewport);
  }

  /**
   * Consume initial navigation once; a saved checkpoint or attach-only collab tab never sends an initial navigate.
   * @param initialUrl - explicit typed-open address, or absence.
   * @param attachOnly - when true, only attach to the existing server stream without navigating.
   */
  start(initialUrl: string | undefined, attachOnly = false): void {
    if (this.started || this.disposed) return;
    this.started = true;
    if (!attachOnly && initialUrl !== undefined) this.loadUrl(initialUrl);
  }

  /** Load the saved address only after an explicit restore action. */
  restore(): void {
    const target = this.store.getSnapshot().restoreTarget;
    if (target !== undefined) this.loadUrl(target.url);
  }

  /**
   * Validate an address before navigation, publishing invalid input for correction.
   * @param value - address-bar or typed-open input.
   */
  loadUrl(value: string): void {
    if (this.disposed) return;
    const parsed = this.parse(value);
    if (!parsed.ok) {
      this.addressFailed(parsed.reason);
      return;
    }
    this.command(() => {
      this.page.frame.loadUrl(parsed.target);
    });
  }

  /** Persist uncommitted address-bar text for the lifetime of this tab occurrence. */
  setAddressDraft(value: string): void {
    if (this.disposed) return;
    const current = this.store.getSnapshot();
    if (current.addressDraft === value) return;
    this.store.set({ ...current, addressDraft: value });
  }

  /**
   * Handle an address-bar entry: load it in this tab, or open it in the viewer's default browser.
   * @param value - address-bar input.
   */
  submit(value: string): void {
    if (this.options.preferences.addressOpening() === "sidebar") {
      this.loadUrl(value);
      return;
    }
    if (this.disposed) return;
    const parsed = this.parse(value);
    if (!parsed.ok) {
      this.addressFailed(parsed.reason);
      return;
    }
    this.command(() => {
      this.options.preferences.openExternal(parsed.target.url);
    });
  }

  /** Delegate Back to the page's navigation provider. */
  goBack(): void {
    this.command(() => {
      this.page.frame.goBack();
    });
  }
  /** Delegate Forward to the page's navigation provider. */
  goForward(): void {
    this.command(() => {
      this.page.frame.goForward();
    });
  }
  /** Restore a saved address, or reload the already requested page. */
  reload(): void {
    if (this.store.getSnapshot().restoreTarget !== undefined) this.restore();
    else
      this.command(() => {
        this.page.frame.reload();
      });
  }

  /** Leave local port-forward iframe mode and fall back to server-side stream rendering. */
  switchToStream(): void {
    const fallback = this.page.frame.switchToStream;
    if (fallback !== undefined)
      this.command(() => {
        fallback.call(this.page.frame);
      });
  }

  /** Toggle interactive DOM element picking mode on this tab. */
  setAnnotate(enabled: boolean): void {
    if (this.disposed) return;
    this.page.frame.setAnnotate?.(enabled);
  }

  /** Take control immediately from an active Agent on this tab. */
  takeover(reason?: SidebarBrowserTakeoverReason): void {
    if (this.disposed) return;
    this.page.frame.takeover?.(reason);
  }

  /** Hand control back to the Agent after a user takeover. */
  handback(): void {
    if (this.disposed) return;
    this.page.frame.handback?.();
  }

  /** Dismiss user takeover or handoff prompt back to idle without waking the Agent. */
  dismiss(): void {
    if (this.disposed) return;
    this.page.frame.dismiss?.();
  }

  /** Commit an option index into the active streamed native `<select>` popup. */
  selectOption(popupId: number, optionIndex: number): void {
    if (this.disposed) return;
    this.page.frame.selectOption?.(popupId, optionIndex);
  }

  /** Dismiss the active streamed native `<select>` popup without changing its value. */
  dismissSelectPopup(popupId?: number): void {
    if (this.disposed) return;
    this.page.frame.dismissSelectPopup?.(popupId);
  }

  /**
   * Apply the optional embedding-sandbox control; unsupported providers remain unchanged.
   * @param enabled - whether to enforce the provider's embedding sandbox.
   */
  setSandbox(enabled: boolean): void {
    const sandbox = this.page.frame.sandbox;
    if (sandbox !== undefined)
      this.command(() => {
        sandbox.setEnabled(enabled);
      });
  }

  /**
   * Redirect future checkpoint writes to a replacement Session binding.
   * @param actions - replacement persistence writer.
   */
  rebind(actions: BoundActions<BrowserStore>): void {
    this.actions = actions;
  }

  /**
   * Release the page and detach occurrence and state listeners.
   * @returns after page teardown; repeated callers join the same disposal.
   */
  dispose(): Promise<void> {
    if (this.disposal !== undefined) return this.disposal;
    this.disposed = true;
    this.options.signal.removeEventListener("abort", this.abort);
    this.unsubscribe();
    this.disposal = this.page.frame.dispose();
    return this.disposal;
  }

  private publishSaved(): void {
    if (this.checkpoint !== undefined) this.actions.replace(this.options.tabId, this.checkpoint);
  }

  private parse(value: string): BrowserAddressResult {
    return parseBrowserAddress(value, this.options.preferences.searchEngine());
  }

  private addressFailed(reason: BrowserAddressFailure): void {
    this.store.set({ ...this.store.getSnapshot(), addressFailure: reason });
  }

  private command(run: () => void): void {
    if (this.disposed) return;
    const current = this.store.getSnapshot();
    this.store.set({
      ...current,
      addressDraft: undefined,
      addressFailure: undefined,
      addressRevision: current.addressRevision + 1,
    });
    run();
  }
}

/** Values available once a Sidebar body has committed its content container. */
export interface BrowserMountRequest {
  readonly tabId: TabId;
  readonly signal: AbortSignal;
  readonly viewportId: string;
  readonly initial: BrowserTabState | undefined;
  readonly initialUrl: string | undefined;
  readonly openTab: (request: BrowserOpenTabRequest) => void;
  readonly closeTab?: () => void;
  readonly remoteTabKey?: string;
  readonly collabTab?: boolean;
  readonly createdByAgent?: boolean;
  readonly attachOnly?: boolean;
  readonly initialDisplayUrl?: string;
  readonly onElementAnnotated?: (annotation: BrowserElementAnnotation) => void;
  readonly viewport?: BrowserResolvedViewport;
}

/** Plain Slot callbacks and a framework-bound state source, not a desktop protocol. */
export interface BrowserInjected {
  readonly keyedHooks: {
    readonly browserState: (key: string) => HostObservable<BrowserControllerState> | undefined;
  };
  /** @param request - committed tab and container. @returns ends physical attachment without closing the tab. */
  mount(request: BrowserMountRequest): () => void;
  /** @returns after every page has been disposed. */
  dispose(): Promise<void>;
  /** @param actions - writer from a recreated Session binding. */
  rebind(actions: BoundActions<BrowserStore>): void;
  /** @param tabId - owning tab. @param value - uncommitted address-bar text. */
  setAddressDraft(tabId: TabId, value: string): void;
  /** @param tabId - owning tab. @param value - address-bar entry, opened where the user prefers. */
  submitAddress(tabId: TabId, value: string): void;
  /** @param tabId - tab whose saved address the user requested to restore. */
  restore(tabId: TabId): void;
  /** @param tabId - owning tab. */
  goBack(tabId: TabId): void;
  /** @param tabId - owning tab. */
  goForward(tabId: TabId): void;
  /** Restore a saved address or reload its page. @param tabId - owning tab. */
  reload(tabId: TabId): void;
  /** @param tabId - owning tab. @param enabled - provider's optional sandbox control. */
  setSandbox(tabId: TabId, enabled: boolean): void;
  /** @param tabId - owning tab leaving native port-forward mode for stream rendering. */
  switchToStream(tabId: TabId): void;
  /** @param tabId - owning tab toggling interactive DOM element picking mode. */
  setAnnotate(tabId: TabId, enabled: boolean): void;
  /** @param tabId - owning tab taking control from an active Agent. */
  takeover(tabId: TabId, reason?: SidebarBrowserTakeoverReason): void;
  /** @param tabId - owning tab handing control back to an Agent. */
  handback(tabId: TabId): void;
  /** @param tabId - owning tab dismissing user takeover or handoff without waking the Agent. */
  dismiss(tabId: TabId): void;
  /** @param tabId - owning tab committing a choice to its active `<select>` popup. */
  selectOption(tabId: TabId, popupId: number, optionIndex: number): void;
  /** @param tabId - owning tab dismissing its active `<select>` popup. */
  dismissSelectPopup(tabId: TabId, popupId?: number): void;
  /** @param tabId - owning tab. @param viewport - resolved logical viewport geometry. */
  setViewport(tabId: TabId, viewport: BrowserResolvedViewport): void;
}

/**
 * Own tab-occurrence controllers behind Session-scoped callbacks.
 * @param actions - persisted view-state writer.
 * @param createPage - composition-selected provider.
 * @param isTabOpen - authoritative layout membership, independent of mounted bodies and plugin lifetime.
 * @param preferences - live search engine and address-bar destination.
 * @returns tab callbacks.
 */
export function createBrowserControllers(
  actions: BoundActions<BrowserStore>,
  createPage: BrowserPageFactory,
  isTabOpen: (tabId: TabId) => boolean,
  preferences: BrowserPreferences,
  onElementAnnotated?: (annotation: BrowserElementAnnotation) => void,
): BrowserInjected {
  let currentActions = actions;
  const controllers = new Map<
    TabId,
    {
      readonly signal: AbortSignal;
      readonly controller: BrowserController;
      readonly forget: () => void;
    }
  >();
  const controller = (id: TabId): BrowserController | undefined => controllers.get(id)?.controller;
  return {
    keyedHooks: { browserState: (key) => controller(key as TabId) },
    mount(request) {
      const { tabId, signal } = request;
      if (signal.aborted) return () => {};
      let held = controllers.get(tabId);
      if (held?.signal !== signal) {
        if (held !== undefined) {
          held.signal.removeEventListener("abort", held.forget);
          void held.controller.dispose();
        }
        const created = new BrowserController({
          ...request,
          actions: currentActions,
          createPage,
          preferences,
          ...(onElementAnnotated === undefined ? {} : { onElementAnnotated }),
        });
        const forget = (): void => {
          controllers.delete(tabId);
          // Plugin unload also aborts occurrences; only layout removal deletes saved navigation.
          if (!isTabOpen(tabId)) currentActions.forget(tabId);
        };
        held = { signal, controller: created, forget };
        controllers.set(tabId, held);
        signal.addEventListener("abort", forget, { once: true });
      }
      if (request.viewport !== undefined) held.controller.setViewport(request.viewport);
      const hide = held.controller.mount(request.viewportId);
      held.controller.start(request.initialUrl, request.attachOnly === true);
      return hide;
    },
    dispose: async () => {
      const pending = [...controllers.values()].map(({ signal, controller, forget }) => {
        signal.removeEventListener("abort", forget);
        return controller.dispose();
      });
      controllers.clear();
      await Promise.all(pending);
    },
    rebind: (actions) => {
      currentActions = actions;
      for (const { controller } of controllers.values()) controller.rebind(actions);
    },
    setAddressDraft: (id, value) => {
      controller(id)?.setAddressDraft(value);
    },
    submitAddress: (id, value) => {
      controller(id)?.submit(value);
    },
    restore: (id) => {
      controller(id)?.restore();
    },
    goBack: (id) => {
      controller(id)?.goBack();
    },
    goForward: (id) => {
      controller(id)?.goForward();
    },
    reload: (id) => {
      controller(id)?.reload();
    },
    setSandbox: (id, enabled) => {
      controller(id)?.setSandbox(enabled);
    },
    switchToStream: (id) => {
      controller(id)?.switchToStream();
    },
    setAnnotate: (id, enabled) => {
      controller(id)?.setAnnotate(enabled);
    },
    takeover: (id, reason) => {
      controller(id)?.takeover(reason);
    },
    handback: (id) => {
      controller(id)?.handback();
    },
    dismiss: (id) => {
      controller(id)?.dismiss();
    },
    selectOption: (id, popupId, optionIndex) => {
      controller(id)?.selectOption(popupId, optionIndex);
    },
    dismissSelectPopup: (id, popupId) => {
      controller(id)?.dismissSelectPopup(popupId);
    },
    setViewport: (id, viewport) => {
      controller(id)?.setViewport(viewport);
    },
  };
}
