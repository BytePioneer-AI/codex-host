import type { z } from "zod";
import type {
  desktopExtensionLocalizedTextSchema,
  DesktopExtensionDispose,
} from "./desktop-extensions.js";
import type { JsonObject, JsonValue } from "./json-value.js";
import type { ThreadTreeSnapshot } from "./thread-tree-watch.js";

export const WEB_EXTENSION_REGIONS = [
  "app",
  "topbar",
  "sidebar",
  "conversation",
  "composer-dock",
] as const;
export type WebExtensionRegion = (typeof WEB_EXTENSION_REGIONS)[number];
export type WebExtensionDispose = DesktopExtensionDispose;
export type WebExtensionMount = {
  container: HTMLElement;
  dispose: () => void;
};
export interface WebExtensionActiveSession {
  readonly id: string;
  readonly title: string;
  readonly cwd: string | null;
  readonly workspaceId: string | null;
  readonly isBlank: boolean;
  readonly isRemote: boolean;
  readonly running: boolean;
}
export type WebExtensionLocalizedText = z.infer<typeof desktopExtensionLocalizedTextSchema>;
export type WebExtensionRender = (
  container: HTMLElement,
  signal: AbortSignal,
  /* eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- Render may not need a disposer. */
) => void | WebExtensionDispose | Promise<void | WebExtensionDispose>;
export type WebExtensionContribution = {
  id: string;
  title: WebExtensionLocalizedText;
  render: WebExtensionRender;
};

export interface WebExtensionRightSidebarTabContext {
  readonly signal: AbortSignal;
  readonly tabId: string;
  readonly sessionId: string;
  /** Live snapshot of the session owning this tab, or null if unavailable. */
  readonly session: WebExtensionActiveSession | null;
  /** Subscribe to changes for this tab's owning session without replaying the initial snapshot. */
  onSessionChange(listener: (session: WebExtensionActiveSession | null) => void): () => void;
  /** Latest navigation params passed via openTab/toggleTab, if any. */
  readonly params?: JsonValue;
  /** Subscribe to subsequent navigation params updates while this tab remains mounted. */
  onParamsChange?(listener: (params: JsonValue | undefined) => void): () => void;
  /** Override this tab's chip title, or pass null to restore the default localized title. */
  setTitle(title: string | WebExtensionLocalizedText | null): void;
  /** Close this tab instance. */
  close(): void;
}

export type WebExtensionRightSidebarTabRender = (
  container: HTMLElement,
  context: WebExtensionRightSidebarTabContext,
  /* eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- Render may not need a disposer. */
) => void | WebExtensionDispose | Promise<void | WebExtensionDispose>;

export interface WebExtensionRightSidebarTab {
  id: string;
  title: WebExtensionLocalizedText;
  description?: WebExtensionLocalizedText;
  icon?: string;
  multiple?: boolean;
  keepMounted?: boolean;
  showInGuide?: boolean;
  pinInStrip?: boolean;
  render: WebExtensionRightSidebarTabRender;
}

export interface WebExtensionRightSidebarOpenOptions {
  params?: JsonValue;
  revealIfOpened?: boolean;
}

export interface WebExtensionRightSidebarApi {
  registerTab(tab: WebExtensionRightSidebarTab): () => void;
  /** Expand the right sidebar if collapsed and open or focus the tab. Returns false when unregistered or no active session exists. */
  openTab(id: string, options?: WebExtensionRightSidebarOpenOptions): boolean;
  /** Close the tab when currently active and visible (returning false), otherwise open and expand the right sidebar (returning true). Returns false when unavailable. */
  toggleTab(id: string, options?: WebExtensionRightSidebarOpenOptions): boolean;
}

/** IDs are canonical in this Host's CH catalog, including its projected remote IDs. */
export interface WebExtensionSidebarKey {
  readonly kind: "thread" | "group" | "project" | "section";
  readonly id: string;
}

export interface WebExtensionSidebarItem extends WebExtensionSidebarKey {
  readonly title: string;
  readonly harnessId?: string | undefined;
  readonly projectTitle?: string | undefined;
}

export interface WebExtensionSidebarAction {
  readonly id: string;
  readonly title: WebExtensionLocalizedText;
  readonly kind?: WebExtensionSidebarKey["kind"];
  run(item: WebExtensionSidebarItem): void;
  /** Opt this activation's hidden keys into the sidebar stash filter and its reverse action. */
  readonly restore?: {
    readonly title: WebExtensionLocalizedText;
    run(item: WebExtensionSidebarItem): void;
  };
}

export interface WebExtensionStashedItem extends WebExtensionSidebarItem {
  /** Epoch milliseconds, or null for manual restoration. */
  readonly dueAt: number | null;
}

export interface WebExtensionSidebarApi {
  registerAction(action: WebExtensionSidebarAction): () => void;
  /** Replace this activation's filter in the ordinary sidebar; does not affect search or the catalog. */
  setHidden(keys: readonly WebExtensionSidebarKey[]): void;
  /** Replace this activation's stash. The badge invokes the action to edit, the menu invokes restore. */
  setStashed(items: readonly WebExtensionStashedItem[], syncError?: string): void;
}

export interface WebExtensionApi {
  readonly id: string;
  readonly signal: AbortSignal;
  readonly apiVersion: 1;
  dom: {
    /** HTMLElement parent or a stable data-cx-region value. Returns undefined if absent. */
    mount(
      target: HTMLElement | WebExtensionRegion,
      position?: "append" | "prepend",
    ): WebExtensionMount | undefined;
    mark(target: Element, name: string): void;
    unmark(target: Element, name: string): void;
  };
  track(dispose: WebExtensionDispose): void;
  assets: { url(path: string): string };
  storage: {
    get(): Promise<JsonObject>;
    set(values: JsonObject): Promise<JsonObject>;
    onChange(listener: (values: JsonObject) => void): () => void;
  };
  backend: { invoke(method: string, params?: JsonValue): Promise<JsonValue> };
  session: {
    /** Current main-view session snapshot, or null when no session is active or a global main panel is shown. */
    getActive(): WebExtensionActiveSession | null;
    /** Subscribe to main-view active-session changes without replaying the initial snapshot. */
    onChange(listener: (session: WebExtensionActiveSession | null) => void): () => void;
  };
  threads?: {
    /** Subscribe to read-only delegation and context handoff relationships across local Threads. */
    watchTree(callback: (tree: ThreadTreeSnapshot) => void): () => void;
  };
  navigate?: {
    /** Navigate CH Web to a local or known Thread, loading its summary if needed. */
    openThread(threadId: string): Promise<void>;
  };
  harnesses?: {
    /** Describe a known Harness's display name and icon URL for UI rendering. */
    describe(harnessId: string): { name: string; icon?: string } | undefined;
  };
  tabIcon?: { set(pngDataUrl: string | null): void };
  settings: { registerPage(page: WebExtensionContribution): () => void };
  panels: {
    register(panel: WebExtensionContribution & { placement: "main" | "sidebar" }): () => void;
  };
  sidebar?: WebExtensionSidebarApi;
  rightSidebar?: WebExtensionRightSidebarApi;
}
export interface WebExtensionModule {
  /* eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- A CSS/DOM-only extension may not need a disposer. */
  activate(api: WebExtensionApi): void | WebExtensionDispose | Promise<void | WebExtensionDispose>;
}
