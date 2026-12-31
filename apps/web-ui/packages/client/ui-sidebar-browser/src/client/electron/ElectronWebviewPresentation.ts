/** Electron tag DOM inside a Sidebar-owned, stable content container. */
import type { DesktopBrowserReservation } from "../../types.ts";
import type { BrowserResolvedViewport } from "../../browser-viewport.ts";
import { computeBrowserViewportFit } from "../../browser-viewport.ts";
import type { BrowserPresentation } from "../view/BrowserPresentation.ts";
import css from "../view/Browser.module.css";

/** The Electron tag API used by its navigation provider. */
export interface WebviewElement extends HTMLElement {
  loadURL(url: string): Promise<void>;
  getURL(): string;
  getTitle(): string;
  canGoBack(): boolean;
  canGoForward(): boolean;
  clearHistory(): void;
  goBack(): void;
  goForward(): void;
  reload(): void;
  isLoading(): boolean;
}

/** Physical attachment notifications; hiding a retained Sidebar body emits neither. */
export interface ElectronPresentationEvents {
  readonly mounted: () => void;
  readonly unmounted: () => void;
}

/** Owns tag creation and attachment, without measuring or following another element. */
export class ElectronWebviewPresentation implements BrowserPresentation {
  private element: WebviewElement | undefined;
  private host: HTMLElement | undefined;
  private viewport: BrowserResolvedViewport = { kind: "adaptive" };
  private resizeObserver: ResizeObserver | undefined;

  constructor(private readonly events: ElectronPresentationEvents) {}

  /** @param viewportId - committed content container. @returns ends attachment and releases its guest. */
  mount(viewportId: string): () => void {
    const host = document.getElementById(viewportId);
    if (host === null) throw new Error("Electron presentation: content container is not mounted");
    if (this.host !== undefined) this.events.unmounted();
    this.host = host;
    this.resizeObserver?.disconnect();
    this.resizeObserver =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(() => {
            if (this.viewport.kind === "fixed") this.applyViewportLayout();
          })
        : undefined;
    this.resizeObserver?.observe(host);
    this.applyViewportLayout();
    this.events.mounted();
    return () => {
      if (this.host !== host) return;
      this.resizeObserver?.disconnect();
      this.resizeObserver = undefined;
      this.clearHostViewport(host);
      this.events.unmounted();
      this.host = undefined;
    };
  }

  /** Apply the fixed logical viewport layout or restore adaptive full-container sizing. */
  setViewport(viewport: BrowserResolvedViewport): void {
    this.viewport = viewport;
    this.applyViewportLayout();
  }

  /**
   * Configure a detached webview for an approved guest reservation.
   * @param reservation - main-approved partition and bootstrap lease.
   * @returns a detached, configured webview.
   */
  createElement(reservation: DesktopBrowserReservation): WebviewElement {
    const element = document.createElement("webview") as WebviewElement;
    element.className = css.webview as string;
    element.dataset.sidebarBrowserFrame = "webview";
    element.setAttribute("name", reservation.lease);
    element.setAttribute("partition", reservation.partition);
    element.setAttribute("allowpopups", "");
    element.setAttribute("src", "about:blank#" + reservation.lease);
    return element;
  }

  /**
   * Attach a prepared guest, removing any previous guest DOM from the container.
   * @param element - configured guest with its navigation listeners already installed.
   * @throws when no content container is mounted.
   */
  present(element: WebviewElement): void {
    if (this.host === undefined)
      throw new Error("Electron presentation: cannot attach without a content container");
    this.clear();
    this.element = element;
    this.host.append(element);
    this.applyViewportLayout();
  }

  /**
   * Set the guest element's accessible label.
   * @param title - observed document title.
   */
  show(title: string): void {
    this.element?.setAttribute("aria-label", title);
  }

  /** Destroy only the guest DOM; a replacement may use the same mounted container. */
  clear(): void {
    this.element?.remove();
    this.element = undefined;
  }

  /** Destroy the guest DOM and release its content container. */
  dispose(): void {
    this.resizeObserver?.disconnect();
    this.resizeObserver = undefined;
    if (this.host !== undefined) this.clearHostViewport(this.host);
    this.clear();
    this.host = undefined;
  }

  private clearHostViewport(host: HTMLElement): void {
    if (host.dataset !== undefined) delete host.dataset.sidebarBrowserViewport;
  }

  private applyViewportLayout(): void {
    const host = this.host;
    const element = this.element;
    if (host !== undefined) {
      if (this.viewport.kind === "fixed") {
        if (host.dataset !== undefined) host.dataset.sidebarBrowserViewport = "fixed";
      } else {
        this.clearHostViewport(host);
      }
    }
    if (element === undefined) return;
    const style = (element as { style?: CSSStyleDeclaration }).style;
    if (style === undefined) return;
    if (this.viewport.kind === "adaptive") {
      style.position = "";
      style.left = "";
      style.top = "";
      style.width = "";
      style.height = "";
      style.transform = "";
      style.transformOrigin = "";
      style.flex = "";
      return;
    }
    const rect = host?.getBoundingClientRect?.();
    const fit = computeBrowserViewportFit(
      this.viewport.width,
      this.viewport.height,
      rect?.width ?? 0,
      rect?.height ?? 0,
    );
    style.position = "absolute";
    style.left = `${String(fit.offsetX)}px`;
    style.top = `${String(fit.offsetY)}px`;
    style.width = `${String(this.viewport.width)}px`;
    style.height = `${String(this.viewport.height)}px`;
    style.transform = `scale(${String(fit.scale)})`;
    style.transformOrigin = "top left";
    style.flex = "0 0 auto";
  }
}
