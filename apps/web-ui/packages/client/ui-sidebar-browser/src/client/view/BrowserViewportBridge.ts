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
  /** Persist one change; resolves false when the write was refused or failed. */
  setDefaultViewport(value: string): Promise<boolean>;
  saveCustomViewport(template: BrowserCustomViewportTemplate): Promise<boolean>;
  deleteCustomViewport(id: string): Promise<boolean>;
}
