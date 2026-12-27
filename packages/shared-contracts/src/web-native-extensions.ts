import type { z } from "zod";
import type {
  desktopExtensionLocalizedTextSchema,
  DesktopExtensionDispose,
} from "./desktop-extensions.js";
import type { JsonObject, JsonValue } from "./json-value.js";
import type { ThreadGroupsSnapshot } from "./thread-groups-watch.js";
import type { ThreadTreeSnapshot } from "./thread-tree-watch.js";
import type {
  GitRemoteCapabilities,
  WebGitBranchesParams,
  WebGitBranchesResult,
  WebGitCommitFilesParams,
  WebGitCommitFilesResult,
  WebGitDiffParams,
  WebGitDiffResult,
  WebGitLogParams,
  WebGitLogResult,
  WebGitReadonlyMethod,
  WebGitReposParams,
  WebGitReposResult,
  WebGitStatusParams,
  WebGitStatusResult,
} from "./web-git.js";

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

export type WebExtensionMessageRole = "user" | "assistant";
export type WebExtensionMessageKind = "user" | "steering" | "assistant-step";
export type WebExtensionMessageMountPosition = "append" | "prepend";

export interface WebExtensionMessageMountOptions {
  /** Attachment placement relative to the message body (`"append"` below, `"prepend"` above). Defaults to `"append"`. */
  readonly position?: WebExtensionMessageMountPosition;
}

export interface WebExtensionObserveMessagesOptions {
  /**
   * Deliver callbacks while an assistant message is still streaming (`isStreaming === true`).
   * Defaults to `false` so extensions only process settled messages and never interfere with active streaming DOM diffing.
   */
  readonly includeStreaming?: boolean;
}

export interface WebExtensionObservedMessage {
  readonly sessionId: string;
  readonly messageId: string | null;
  readonly nodeKey: string;
  readonly turn: number | null;
  readonly role: WebExtensionMessageRole;
  readonly kind: WebExtensionMessageKind;
  readonly isStreaming: boolean;
  readonly cwd: string | null;
  /** Read-only view reference to the rendered message content element; use `mount()` instead of mutating React-managed children. */
  readonly element: HTMLElement;
  /** Aborted when the message unmounts, rebuilds, switches session, unsubscribes, or when the extension unloads. */
  readonly signal: AbortSignal;
  /** Mount an extension-owned container in an isolated host tray adjacent to this message. */
  mount(options?: WebExtensionMessageMountOptions): WebExtensionMount;
}

export type WebExtensionMessageObserver = (
  message: WebExtensionObservedMessage,
) => void | WebExtensionDispose | Promise<void | WebExtensionDispose>;

export interface WebExtensionConversationApi {
  /**
   * Observe rendered conversation messages. Defaults to settled (non-streaming) messages only.
   * Returns a disposer function that stops observing and cleans up this subscription's mounts.
   */
  observeMessages(
    callback: WebExtensionMessageObserver,
    options?: WebExtensionObserveMessagesOptions,
  ): () => void;
}

export interface WebExtensionGitRequestOptions {
  readonly signal?: AbortSignal;
}

export interface WebExtensionGitCapabilities {
  readonly readOnly: true;
  readonly transports: GitRemoteCapabilities;
  readonly operations: readonly WebGitReadonlyMethod[];
}

export interface WebExtensionGitApi {
  /** Read-only capability declaration separating SSH and Remote Peer transports. */
  readonly capabilities: WebExtensionGitCapabilities;
  /** List Git repositories accessible to the specified session (local or remote). */
  repos(
    params: WebGitReposParams,
    options?: WebExtensionGitRequestOptions,
  ): Promise<WebGitReposResult>;
  /** Read branch, ahead/behind, staged, unstaged, untracked, and conflicted files. */
  status(
    params: WebGitStatusParams,
    options?: WebExtensionGitRequestOptions,
  ): Promise<WebGitStatusResult>;
  /** List current branch plus local and remote branches for a repository. */
  branches(
    params: WebGitBranchesParams,
    options?: WebExtensionGitRequestOptions,
  ): Promise<WebGitBranchesResult>;
  /** Read paginated commit history (`limit` and `skip`). */
  log(params: WebGitLogParams, options?: WebExtensionGitRequestOptions): Promise<WebGitLogResult>;
  /** Read files changed in a single commit. */
  commitFiles(
    params: WebGitCommitFilesParams,
    options?: WebExtensionGitRequestOptions,
  ): Promise<WebGitCommitFilesResult>;
  /** Read a bounded file diff for working tree (`staged`, `unstaged`, `head`) or a `commit`. */
  diff(
    params: WebGitDiffParams,
    options?: WebExtensionGitRequestOptions,
  ): Promise<WebGitDiffResult>;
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
    /** Subscribe to read-only local Group Chat memberships across Threads. Older hosts may omit this method. */
    watchGroups?(callback: (snapshot: ThreadGroupsSnapshot) => void): () => void;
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
    /** Select this extension's registered main panel by local id. Returns false if unavailable. */
    openMain?(id: string): boolean;
    register(panel: WebExtensionContribution & { placement: "main" | "sidebar" }): () => void;
  };
  rightSidebar?: WebExtensionRightSidebarApi;
  conversation?: WebExtensionConversationApi;
  /** Read-only Git inspection for local and authorized remote sessions. Older hosts may omit this. */
  git?: WebExtensionGitApi;
}
export interface WebExtensionModule {
  /* eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- A CSS/DOM-only extension may not need a disposer. */
  activate(api: WebExtensionApi): void | WebExtensionDispose | Promise<void | WebExtensionDispose>;
}
