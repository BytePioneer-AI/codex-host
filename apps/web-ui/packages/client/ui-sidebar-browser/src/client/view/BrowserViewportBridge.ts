/** Live Sidebar Browser viewport settings shared with the toolbar picker. */
import type { ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import type { BrowserCustomViewportTemplate } from "../../browser-viewport.ts";

/** Default viewport value and saved custom templates from Host settings. */
export interface BrowserViewportSettingsSnapshot {
  readonly defaultViewport: string;
  readonly customViewports: readonly BrowserCustomViewportTemplate[];
}

/** Settings bridge passed from the plugin to the browser toolbar. */
export interface BrowserViewportBridge {
  readonly settings: ObservableSnapshot<BrowserViewportSettingsSnapshot>;
  setDefaultViewport(value: string): void;
  saveCustomViewport(template: BrowserCustomViewportTemplate): void;
  deleteCustomViewport(id: string): void;
}
