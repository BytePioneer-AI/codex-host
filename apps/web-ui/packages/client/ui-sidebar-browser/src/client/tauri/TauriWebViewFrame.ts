/** Tauri 2 native child Webview navigation provider behind the shared BrowserFrame interface. */
import { createSnapshotStore, type SnapshotStore } from "@deepseek-ai/dsh-client-store";
import { isBrowserElementAnnotation } from "@codexhost/shared-contracts/browser-annotation";
import {
  isSidebarBrowserRemoteSessionId,
  type SidebarBrowserForwardFallbackReason,
  type SidebarBrowserForwardResponse,
  type SidebarBrowserHostUnavailableReason,
} from "@codexhost/shared-contracts/sidebar-browser";
import {
  emptyBrowserFrame,
  type BrowserFrame,
  type BrowserFrameState,
} from "../browser/BrowserFrame.ts";
import type { BrowserPageOptions } from "../browser/BrowserPage.ts";
import { browserAddressCheckpoint, currentBrowserTarget } from "../browser/BrowserPersistence.ts";
import { parseBrowserAddress, type BrowserTarget } from "../browser/url.ts";
import {
  isLocalBrowserHostname,
  isLoopbackNavigationUrl,
  requestSidebarBrowserForward,
} from "../remote/port-forward.ts";
import type {
  TauriSidebarBrowserBounds,
  TauriSidebarBrowserBridge,
  TauriSidebarBrowserEvent,
} from "./bridge.ts";
import type { TauriWebViewPresentation } from "./TauriWebViewPresentation.ts";

interface ActiveForwardMapping {
  readonly localOrigin: string;
  readonly displayOrigin: string;
  readonly localPort: number;
  readonly remotePort: number;
  readonly remapped: boolean;
  readonly hostName?: string;
}

function mapRemoteForwardFallback(reason: SidebarBrowserForwardFallbackReason): {
  readonly reason: SidebarBrowserHostUnavailableReason;
  readonly retriable: boolean;
} {
  switch (reason) {
    case "peer-offline":
      return { reason: "peer-offline", retriable: true };
    case "peer-unsupported":
      return { reason: "peer-unsupported", retriable: false };
    case "not-remote-peer":
      return { reason: "unsupported-host", retriable: false };
    default:
      return { reason: "peer-connect-failed", retriable: true };
  }
}

export interface TauriWebViewFrameDeps {
  readonly isLocalOrigin?: () => boolean;
  readonly resolveForward?: (
    sessionId: string,
    url: string,
    signal?: AbortSignal,
  ) => Promise<SidebarBrowserForwardResponse>;
}

function defaultIsLocalOrigin(): boolean {
  return typeof location !== "undefined" && isLocalBrowserHostname(location.hostname);
}

function sameEffectiveBounds(
  a: TauriSidebarBrowserBounds | undefined,
  b: TauriSidebarBrowserBounds,
): boolean {
  if (a === undefined) return false;
  return (
    a.visible === b.visible &&
    Math.abs(a.x - b.x) < 0.5 &&
    Math.abs(a.y - b.y) < 0.5 &&
    Math.abs(a.width - b.width) < 0.5 &&
    Math.abs(a.height - b.height) < 0.5 &&
    a.viewportWidth === b.viewportWidth &&
    a.viewportHeight === b.viewportHeight
  );
}

const MAX_FORWARD_HISTORY = 16;

function translateForwardedUrl(rawUrl: string, mapping: ActiveForwardMapping): string | undefined {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.origin !== mapping.localOrigin) return undefined;
    return `${mapping.displayOrigin}${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return undefined;
  }
}

/**
 * Owns one right-sidebar native child Webview tab in the Tauri Desktop shell.
 * Renders public URLs, local loopback URLs, and forwarded remote Peer URLs
 * directly inside the native child Webview with zero image-frame streaming.
 */
export class TauriWebViewFrame implements BrowserFrame {
  private readonly store: SnapshotStore<BrowserFrameState>;
  private readonly isLocalOrigin: () => boolean;
  private readonly resolveForward: (
    sessionId: string,
    url: string,
    signal?: AbortSignal,
  ) => Promise<SidebarBrowserForwardResponse>;
  private readonly unsubscribeEvents: () => void;

  private checkpoint: BrowserTarget | undefined;
  private revision = 0;
  private disposed = false;
  private disposal: Promise<void> | undefined;
  private mounted = false;
  private ensured = false;
  private evicted = false;
  private ensuring: Promise<void> | undefined;
  private hasRequestedPage = false;
  private latestBounds: TauriSidebarBrowserBounds = {
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    visible: false,
  };
  private lastSentBounds: TauriSidebarBrowserBounds | undefined;
  private forwardAbort: AbortController | undefined;
  private activeForward: ActiveForwardMapping | undefined;
  private readonly forwardHistory = new Map<string, ActiveForwardMapping>();

  constructor(
    private readonly options: BrowserPageOptions,
    private readonly webviewTabId: string,
    private readonly sessionId: string,
    private readonly bridge: TauriSidebarBrowserBridge,
    private readonly presentation: TauriWebViewPresentation,
    deps?: TauriWebViewFrameDeps,
  ) {
    this.checkpoint = currentBrowserTarget(options.initial);
    this.store = createSnapshotStore({
      ...emptyBrowserFrame(),
      carrierKind: "tauri",
      annotating: false,
      annotateSupported: typeof this.bridge.setAnnotate === "function",
    });
    this.isLocalOrigin = deps?.isLocalOrigin ?? defaultIsLocalOrigin;
    this.resolveForward = deps?.resolveForward ?? requestSidebarBrowserForward;
    this.unsubscribeEvents = this.bridge.subscribe((event) => {
      this.handleEvent(event);
    });
  }

  getSnapshot = (): BrowserFrameState => this.store.getSnapshot();
  subscribe = (listener: () => void): (() => void) => this.store.subscribe(listener);

  /** Called by presentation when the DOM viewport slot mounts. */
  attach(bounds: TauriSidebarBrowserBounds): void {
    if (this.disposed) return;
    this.mounted = true;
    this.latestBounds = bounds;
    if (this.maybeRestoreEvicted()) return;
    this.syncBoundsIfEnsured();
  }

  /** Called by presentation when the DOM viewport slot unmounts. */
  detach(): void {
    this.mounted = false;
    this.latestBounds = { ...this.latestBounds, visible: false };
    this.syncBoundsIfEnsured();
  }

  /** Called by presentation when CSS geometry, zoom, or overlay visibility changes. */
  boundsChanged(bounds: TauriSidebarBrowserBounds): void {
    this.latestBounds = bounds;
    if (this.maybeRestoreEvicted()) return;
    this.syncBoundsIfEnsured();
  }

  loadUrl(target: BrowserTarget): void {
    if (this.disposed) return;
    const current = this.store.getSnapshot();
    const revision = ++this.revision;
    this.hasRequestedPage = true;
    this.evicted = false;
    this.forwardAbort?.abort();
    this.forwardAbort = undefined;
    this.activeForward = undefined;

    this.store.set({
      ...current,
      target,
      address: "requested",
      loading: true,
      error: undefined,
      unavailable: undefined,
      remoteHost: undefined,
      externalUrl: undefined,
      portForward: undefined,
      annotating: false,
    });
    this.persist(target);

    if (this.isLocalOrigin() && isLoopbackNavigationUrl(target.url)) {
      const lookup = new AbortController();
      this.forwardAbort = lookup;
      void this.resolveForward(this.sessionId, target.url, lookup.signal).then((result) => {
        if (this.disposed || lookup.signal.aborted || this.revision !== revision) return;
        if (this.forwardAbort === lookup) this.forwardAbort = undefined;
        if (result.mode === "forwarded" && result.scope !== "local") {
          const displayParsed = parseBrowserAddress(result.displayUrl);
          const displayTarget = displayParsed.ok ? displayParsed.target : target;
          try {
            const localOrigin = new URL(result.localUrl).origin;
            const displayOrigin = new URL(displayTarget.url).origin;
            const mapping: ActiveForwardMapping = {
              localOrigin,
              displayOrigin,
              localPort: result.localPort,
              remotePort: result.remotePort,
              remapped: result.remapped,
              ...(result.hostName === undefined ? {} : { hostName: result.hostName }),
            };
            this.activeForward = mapping;
            this.rememberForwardMapping(mapping);
          } catch {
            this.activeForward = undefined;
          }
          const latest = this.store.getSnapshot();
          this.store.set({
            ...latest,
            target: displayTarget,
            externalUrl: result.localUrl,
            unavailable: undefined,
            portForward: {
              localUrl: result.localUrl,
              localPort: result.localPort,
              remotePort: result.remotePort,
              remapped: result.remapped,
              ...(result.hostName === undefined ? {} : { hostName: result.hostName }),
              canSwitchToStream: false,
            },
          });
          this.persist(displayTarget);
          void this.openInNativeWebview(result.localUrl, revision);
          return;
        }
        if (result.mode === "stream" && isSidebarBrowserRemoteSessionId(this.sessionId)) {
          const mapped = mapRemoteForwardFallback(result.reason);
          const latest = this.store.getSnapshot();
          this.store.set({
            ...latest,
            loading: false,
            error: undefined,
            ...(result.hostName === undefined ? {} : { remoteHost: { hostName: result.hostName } }),
            unavailable: {
              reason: mapped.reason,
              retriable: mapped.retriable,
              autoRetrying: false,
              ...(result.hostName === undefined ? {} : { hostName: result.hostName }),
            },
          });
          this.syncBoundsIfEnsured();
          return;
        }
        // Local session or non-forwarded loopback: render target directly in native child Webview.
        void this.openInNativeWebview(target.url, revision);
      });
      return;
    }

    void this.openInNativeWebview(target.url, revision);
  }

  goBack(): void {
    if (this.disposed || !this.ensured || !this.store.getSnapshot().canGoBack) return;
    this.store.set({
      ...this.store.getSnapshot(),
      loading: true,
      error: undefined,
      annotating: false,
    });
    void this.bridge.navAction(this.webviewTabId, "back").catch((error: unknown) => {
      this.reportError(error);
    });
  }

  goForward(): void {
    if (this.disposed || !this.ensured || !this.store.getSnapshot().canGoForward) return;
    this.store.set({
      ...this.store.getSnapshot(),
      loading: true,
      error: undefined,
      annotating: false,
    });
    void this.bridge.navAction(this.webviewTabId, "forward").catch((error: unknown) => {
      this.reportError(error);
    });
  }

  reload(): void {
    const current = this.store.getSnapshot();
    if (this.disposed || current.target === undefined) return;
    // Re-resolve forwarded remote pages so idle-swept or reconnected local listeners are renewed.
    if (
      !this.ensured ||
      current.error !== undefined ||
      current.unavailable !== undefined ||
      this.activeForward !== undefined
    ) {
      this.loadUrl(current.target);
      return;
    }
    this.store.set({ ...current, loading: true, error: undefined, annotating: false });
    void this.bridge.navAction(this.webviewTabId, "reload").catch((error: unknown) => {
      this.reportError(error);
    });
  }

  setAnnotate(enabled: boolean): void {
    if (this.disposed || typeof this.bridge.setAnnotate !== "function") return;
    if (!this.ensured) {
      if (!enabled) this.setAnnotatingState(false);
      return;
    }
    void this.bridge.setAnnotate(this.webviewTabId, enabled).then(
      (active) => {
        if (!this.disposed) this.setAnnotatingState(Boolean(active));
      },
      () => {
        if (!this.disposed) this.setAnnotatingState(false);
      },
    );
  }

  dispose(): Promise<void> {
    if (this.disposal !== undefined) return this.disposal;
    this.disposed = true;
    this.forwardAbort?.abort();
    this.forwardAbort = undefined;
    this.unsubscribeEvents();
    this.presentation.dispose();
    const shouldClose = this.ensured || this.ensuring !== undefined;
    this.ensured = false;
    this.evicted = false;
    this.activeForward = undefined;
    this.forwardHistory.clear();
    this.lastSentBounds = undefined;
    this.disposal = Promise.resolve(this.ensuring)
      .catch(() => {})
      .then(() => (shouldClose ? this.bridge.close(this.webviewTabId).catch(() => {}) : undefined));
    return this.disposal;
  }

  private effectiveBounds(): TauriSidebarBrowserBounds {
    const show =
      !this.disposed &&
      this.mounted &&
      this.hasRequestedPage &&
      this.store.getSnapshot().error === undefined &&
      this.store.getSnapshot().unavailable === undefined &&
      this.latestBounds.visible &&
      this.latestBounds.width >= 1 &&
      this.latestBounds.height >= 1;
    return {
      ...this.latestBounds,
      visible: show,
    };
  }

  private rememberForwardMapping(mapping: ActiveForwardMapping): void {
    this.forwardHistory.delete(mapping.localOrigin);
    this.forwardHistory.set(mapping.localOrigin, mapping);
    while (this.forwardHistory.size > MAX_FORWARD_HISTORY) {
      const oldest = this.forwardHistory.keys().next().value;
      if (oldest === undefined) break;
      this.forwardHistory.delete(oldest);
    }
  }

  private lookupForwardMapping(rawUrl: string): ActiveForwardMapping | undefined {
    try {
      const origin = new URL(rawUrl).origin;
      if (this.activeForward?.localOrigin === origin) return this.activeForward;
      return this.forwardHistory.get(origin);
    } catch {
      return undefined;
    }
  }

  private maybeRestoreEvicted(): boolean {
    if (!this.evicted || this.ensured || this.ensuring !== undefined) return false;
    const target = this.store.getSnapshot().target;
    if (target === undefined || !this.effectiveBounds().visible) return false;
    this.evicted = false;
    this.loadUrl(target);
    return true;
  }

  private syncBoundsIfEnsured(): void {
    if (!this.ensured || this.disposed) return;
    const next = this.effectiveBounds();
    if (sameEffectiveBounds(this.lastSentBounds, next)) return;
    this.lastSentBounds = next;
    void this.bridge.setBounds(this.webviewTabId, next).catch(() => {});
  }

  private async openInNativeWebview(actualUrl: string, revision: number): Promise<void> {
    if (this.disposed || this.revision !== revision) return;
    try {
      if (this.ensuring !== undefined) {
        await this.ensuring;
        if (this.disposed || this.revision !== revision) return;
      }
      if (!this.ensured) {
        const bounds = this.effectiveBounds();
        this.lastSentBounds = bounds;
        const creation = this.bridge.ensure(this.webviewTabId, bounds, actualUrl);
        this.ensuring = creation;
        try {
          await creation;
        } finally {
          if (this.ensuring === creation) this.ensuring = undefined;
        }
        if (this.disposed) {
          void this.bridge.close(this.webviewTabId).catch(() => {});
          return;
        }
        this.ensured = true;
        // Re-sync in case slot bounds or overlay visibility changed while creating the child Webview.
        this.syncBoundsIfEnsured();
        if (this.revision !== revision) return;
        return;
      }
      this.syncBoundsIfEnsured();
      await this.bridge.navigate(this.webviewTabId, actualUrl);
    } catch (error: unknown) {
      if (this.disposed || this.revision !== revision) return;
      this.reportError(error);
    }
  }

  private handleEvent(event: TauriSidebarBrowserEvent): void {
    if (this.disposed || event.tabId !== this.webviewTabId) return;
    if (event.kind === "closed") {
      this.ensured = false;
      this.evicted = this.hasRequestedPage && this.store.getSnapshot().target !== undefined;
      this.lastSentBounds = undefined;
      this.setAnnotatingState(false);
      return;
    }
    if (event.kind === "annotateState") {
      this.setAnnotatingState(event.active);
      return;
    }
    if (event.kind === "annotated") {
      if (isBrowserElementAnnotation(event.annotation)) {
        const mapping = this.lookupForwardMapping(event.annotation.url);
        const translated =
          mapping === undefined ? undefined : translateForwardedUrl(event.annotation.url, mapping);
        this.options.onElementAnnotated?.(
          translated === undefined ? event.annotation : { ...event.annotation, url: translated },
        );
      }
      return;
    }
    if (event.kind === "openTab") {
      const mapping = this.lookupForwardMapping(event.url);
      const translated =
        mapping === undefined ? undefined : translateForwardedUrl(event.url, mapping);
      this.options.openRequested(translated ?? event.url);
      return;
    }

    const current = this.store.getSnapshot();
    if (current.unavailable !== undefined || this.forwardAbort !== undefined) return;
    let target = current.target;
    let address = current.address;
    let externalUrl = current.externalUrl;
    let portForward = current.portForward;

    if (typeof event.url === "string" && event.url !== "") {
      const mapping = this.lookupForwardMapping(event.url);
      const translated =
        mapping === undefined ? undefined : translateForwardedUrl(event.url, mapping);
      if (translated !== undefined && mapping !== undefined) {
        const parsed = parseBrowserAddress(translated);
        if (parsed.ok) {
          this.activeForward = mapping;
          target = {
            ...parsed.target,
            title:
              typeof event.title === "string" && event.title.trim() !== ""
                ? event.title
                : target?.url === parsed.target.url
                  ? target.title
                  : parsed.target.title,
          };
          address = "observed";
          externalUrl = event.url;
          portForward = {
            localUrl: event.url,
            localPort: mapping.localPort,
            remotePort: mapping.remotePort,
            remapped: mapping.remapped,
            ...(mapping.hostName === undefined ? {} : { hostName: mapping.hostName }),
            canSwitchToStream: false,
          };
        }
      } else {
        const parsed = parseBrowserAddress(event.url);
        if (parsed.ok) {
          this.activeForward = undefined;
          externalUrl = undefined;
          portForward = undefined;
          target = {
            ...parsed.target,
            title:
              typeof event.title === "string" && event.title.trim() !== ""
                ? event.title
                : target?.url === parsed.target.url
                  ? target.title
                  : parsed.target.title,
          };
          address = "observed";
        }
      }
    } else if (
      typeof event.title === "string" &&
      event.title.trim() !== "" &&
      target !== undefined
    ) {
      target = { ...target, title: event.title };
    }

    const error =
      typeof event.error === "string" && event.error.trim() !== ""
        ? { code: undefined, description: event.error }
        : event.loading === true
          ? undefined
          : current.error;
    const loading = error === undefined ? (event.loading ?? current.loading) : false;
    const canGoBack = event.canGoBack ?? current.canGoBack;
    const canGoForward = event.canGoForward ?? current.canGoForward;

    this.store.set({
      ...current,
      target,
      address,
      loading,
      canGoBack,
      canGoForward,
      error,
      externalUrl,
      portForward,
    });
    if (error !== undefined) {
      this.syncBoundsIfEnsured();
    }
    if (address === "observed" && target !== undefined) {
      this.persist(target);
    }
  }

  private persist(target: BrowserTarget): void {
    if (target.url === this.checkpoint?.url && target.title === this.checkpoint.title) return;
    this.checkpoint = target;
    this.options.persist(browserAddressCheckpoint(target, this.revision));
  }

  private reportError(error: unknown): void {
    const description = error instanceof Error ? error.message : undefined;
    const current = this.store.getSnapshot();
    this.store.set({
      ...current,
      loading: false,
      error: { code: undefined, description },
      annotating: false,
    });
    this.syncBoundsIfEnsured();
  }

  private setAnnotatingState(active: boolean): void {
    const current = this.store.getSnapshot();
    if (current.annotating === active) return;
    this.store.set({ ...current, annotating: active });
  }
}
