import type { CDPSession, Page } from "playwright-core";
import { BROWSER_ANNOTATION_LIMITS } from "@codexhost/shared-contracts/browser-annotation";
import {
  BrowserAnnotateCdpController,
  type BrowserCdpTransport,
} from "@codexhost/shared-contracts/browser-annotation-engine";
import type { SidebarBrowserServerMessage } from "@codexhost/shared-contracts/sidebar-browser";

interface AnnotateOptions<TViewer> {
  readonly isCurrent: (page: Page, cdp: CDPSession) => boolean;
  readonly canEnable: () => boolean;
  readonly resumeLifecycle: () => Promise<void>;
  readonly toDisplayUrl: (url: string) => string;
  readonly currentTitle: () => string;
  readonly sendToViewer: (viewer: TViewer, message: SidebarBrowserServerMessage) => void;
}

/** One isolated world per page, with a fresh binding token on every change of owner. */
export class SidebarBrowserAnnotate<TViewer extends { visible: boolean }> {
  private controller: BrowserAnnotateCdpController | undefined;
  private unbind: (() => void) | undefined;
  private owner: { viewer: TViewer; navigating: boolean } | undefined;

  constructor(private readonly options: AnnotateOptions<TViewer>) {}

  get active(): boolean {
    return this.controller?.active === true;
  }

  blocksInput(viewer: TViewer): boolean {
    return !!this.owner && (!this.active || this.owner.viewer !== viewer || this.owner.navigating);
  }

  attachPage(page: Page, cdp: CDPSession, mainFrame: string): void {
    const { isCurrent, canEnable, toDisplayUrl, currentTitle, sendToViewer } = this.options;
    if (!isCurrent(page, cdp)) return;
    this.detachPage();
    const onDialog = () => this.disable(true);
    const onCrash = () => this.disable(false);
    const onNavigation = async (frame: ReturnType<Page["mainFrame"]>) => {
      const request = this.owner;
      if (!request || frame !== page.mainFrame()) return;
      request.navigating = true;
      // Playwright can report a history change before the control session receives
      // navigatedWithinDocument. Drain that session before discarding the context.
      await cdp.send("Page.getFrameTree").catch(() => undefined);
      if (this.owner === request) this.disable(false);
    };
    const onSameDocument = ({ frameId }: { frameId: string }) => {
      if (frameId === mainFrame) this.disable(true);
    };
    page.on("dialog", onDialog);
    page.on("crash", onCrash);
    page.on("framenavigated", onNavigation);
    cdp.on("Page.navigatedWithinDocument", onSameDocument);
    this.unbind = () => {
      page.off("dialog", onDialog);
      page.off("crash", onCrash);
      page.off("framenavigated", onNavigation);
      cdp.off("Page.navigatedWithinDocument", onSameDocument);
    };

    const displayUrl = () => toDisplayUrl(page.url());
    const transport: BrowserCdpTransport = {
      send: (method, params) => cdp.send(method as never, params as never),
      onBindingCalled(listener) {
        const report = (event: { name: string; payload: string }) =>
          listener(event.name, event.payload);
        cdp.on("Runtime.bindingCalled", report);
        return () => cdp.off("Runtime.bindingCalled", report);
      },
      isAlive: () => isCurrent(page, cdp) && !page.isClosed(),
      getPageMeta: () => ({ url: displayUrl(), title: currentTitle() }),
    };
    this.controller = new BrowserAnnotateCdpController({
      transport,
      canEnable,
      onStateChange: (active) => this.setState(active),
      onAnnotated: (annotation) => {
        if (!this.owner || this.owner.navigating) return;
        // The picker supplies document.URL, so the engine's fallback URL alone isn't enough.
        const url = displayUrl().slice(0, BROWSER_ANNOTATION_LIMITS.url);
        sendToViewer(this.owner.viewer, { type: "annotated", annotation: { ...annotation, url } });
      },
    });
  }

  detachPage(): void {
    this.disable(false);
    this.controller = undefined;
    this.unbind?.();
    this.unbind = undefined;
  }

  async setEnabled(viewer: TViewer, enabled: boolean): Promise<void> {
    if (!enabled) return this.detachViewer(viewer);
    const controller = this.controller;
    if (!viewer.visible || !controller || !this.options.canEnable()) {
      this.options.sendToViewer(viewer, { type: "annotate-state", active: false });
      return;
    }
    if (this.owner?.viewer === viewer) return;
    this.disable(true);
    // Identity also distinguishes a rapid off/on by the same viewer during resume.
    const request = { viewer, navigating: false };
    this.owner = request;
    await this.options.resumeLifecycle();
    if (this.owner !== request || request.navigating) return;
    if (!(await controller.enable()) && this.owner === request) this.setState(false);
  }

  detachViewer(viewer: TViewer): void {
    if (this.owner?.viewer === viewer) this.disable(true);
  }

  viewerHidden(viewer: TViewer): void {
    this.detachViewer(viewer);
  }

  disable(teardown: boolean): void {
    if (!this.owner) return;
    void this.controller?.disable(teardown);
    // A pending lifecycle resume has no controller token and emits no state change.
    this.setState(false);
  }

  private setState(active: boolean): void {
    const owner = this.owner;
    if (!owner || (active && owner.navigating)) return;
    if (!active) this.owner = undefined;
    this.options.sendToViewer(owner.viewer, { type: "annotate-state", active });
  }
}
