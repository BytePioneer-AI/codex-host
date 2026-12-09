/** Assemble Tauri native child Webview navigation and presentation behind BrowserPage. */
import type { BrowserPage, BrowserPageOptions } from "../browser/BrowserPage.ts";
import type { TauriSidebarBrowserBridge } from "./bridge.ts";
import { TauriWebViewFrame, type TauriWebViewFrameDeps } from "./TauriWebViewFrame.ts";
import { TauriWebViewPresentation } from "./TauriWebViewPresentation.ts";

/**
 * Assemble an idle Tauri native Webview provider; child Webview creation waits
 * for an explicit navigation request so empty/restore states stay unobstructed.
 */
export function createTauriPage(
  options: BrowserPageOptions,
  webviewTabId: string,
  sessionId: string,
  bridge: TauriSidebarBrowserBridge,
  deps?: TauriWebViewFrameDeps,
): BrowserPage {
  let frame!: TauriWebViewFrame;
  const presentation = new TauriWebViewPresentation({
    mounted: (bounds) => {
      frame.attach(bounds);
    },
    unmounted: () => {
      frame.detach();
    },
    boundsChanged: (bounds) => {
      frame.boundsChanged(bounds);
    },
  });
  frame = new TauriWebViewFrame(options, webviewTabId, sessionId, bridge, presentation, deps);
  return { frame, presentation };
}
