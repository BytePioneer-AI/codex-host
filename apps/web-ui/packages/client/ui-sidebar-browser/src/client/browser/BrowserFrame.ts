/** Carrier-neutral page navigation and observable state. */
import type { HostObservable } from "@deepseek-ai/dsh-client-ui-slots";
import type {
  SidebarBrowserControlState,
  SidebarBrowserHostUnavailableReason,
  SidebarBrowserSelectPopup,
  SidebarBrowserTakeoverReason,
} from "@codexhost/shared-contracts/sidebar-browser";
import type { BrowserTarget } from "./url.ts";

/** A loading failure, optionally carrying the underlying browser's diagnostic. */
export interface BrowserLoadError {
  readonly code: number | undefined;
  readonly description: string | undefined;
  /** The connection to the page's host was lost and is being retried. */
  readonly disconnected?: boolean;
}

/** Local loopback port-forward/proxy metadata when rendering a service natively. */
export interface BrowserPortForwardInfo {
  readonly localUrl: string;
  readonly localPort: number;
  readonly remotePort: number;
  readonly remapped: boolean;
  readonly scope?: "local" | "remote";
  readonly hostName?: string;
  /** False when the active carrier renders natively without a server-side stream fallback. */
  readonly canSwitchToStream?: boolean;
}

/** Measured geometry of the streamed remote canvas within the viewport container. */
export interface BrowserStreamMetrics {
  /** Proportional display scale (`displayWidth / sourceWidth`), clamped to `(0, 1]`. */
  readonly scale: number;
  readonly displayWidth: number;
  readonly displayHeight: number;
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  readonly offsetX: number;
  readonly offsetY: number;
}

/** Underlying rendering carrier for a sidebar browser tab. */
export type BrowserCarrierKind = "stream" | "forwarded" | "electron" | "tauri";

/** Target Remote Peer host currently executing the streamed browser session. */
export interface BrowserRemoteHostInfo {
  readonly hostId?: string;
  readonly hostName: string;
}

/** Explicit unavailability state when a remote host cannot serve sidebar browsing. */
export interface BrowserHostUnavailableState {
  readonly reason: SidebarBrowserHostUnavailableReason;
  readonly hostId?: string;
  readonly hostName?: string;
  readonly retriable: boolean;
  /** False when the active carrier requires a manual Retry instead of auto-reconnecting. */
  readonly autoRetrying?: boolean;
}

/** State consumed by common browser chrome, without DOM or carrier identifiers. */
export interface BrowserFrameState {
  readonly target: BrowserTarget | undefined;
  readonly address: "empty" | "requested" | "observed" | "unknown";
  readonly loading: boolean;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  readonly error: BrowserLoadError | undefined;
  /** Undefined when this provider does not expose a sandbox control. */
  readonly sandboxEnabled: boolean | undefined;
  /** Real URL opened by the external-open action when it differs from `target.url`. */
  readonly externalUrl?: string;
  /** Present while the page renders natively via a local loopback proxy or remote Peer forward. */
  readonly portForward?: BrowserPortForwardInfo;
  /** Live Agent/user control state for collaborative tabs. */
  readonly agentControl?: SidebarBrowserControlState;
  /** True when this tab is an Agent-collaborative stream tab. */
  readonly collabTab?: boolean;
  /** Proportional scale ratio (`canvas CSS width / remote viewport width`) when shrunk to fit. */
  readonly streamScale?: number;
  /** Latest canvas display geometry relative to the viewport container. */
  readonly streamMetrics?: BrowserStreamMetrics;
  /** Active proxy dropdown for a clicked native `<select>` element in stream mode. */
  readonly selectPopup?: SidebarBrowserSelectPopup;
  /** Active rendering carrier, used to keep overlays unobstructed on native WebViews. */
  readonly carrierKind?: BrowserCarrierKind;
  /** True while interactive DOM element picking mode is active on this tab. */
  readonly annotating?: boolean;
  /** True when the active carrier supports interactive DOM element picking. */
  readonly annotateSupported?: boolean;
  /** Present when the sidebar browser stream is executing on a Remote Peer host. */
  readonly remoteHost?: BrowserRemoteHostInfo;
  /** Present when a Remote Peer or remote host cannot serve the sidebar browser. */
  readonly unavailable?: BrowserHostUnavailableState;
}

/** Optional iframe policy control, not an Electron process-sandbox switch. */
export interface BrowserSandboxControl {
  /** @param enabled - whether the provider's embedding sandbox is enforced. */
  setEnabled(enabled: boolean): void;
}

/** Navigation owns page lifetime; mounting and hiding belong to BrowserPresentation. */
export interface BrowserFrame extends HostObservable<BrowserFrameState> {
  readonly sandbox?: BrowserSandboxControl;
  /** @param target - validated HTTP(S) address; loading failures are published in state. */
  loadUrl(target: BrowserTarget): void;
  /** Move backward when the provider reports an available entry. */
  goBack(): void;
  /** Move forward when the provider reports an available entry. */
  goForward(): void;
  /** Reload the current address without creating a new history entry. */
  reload(): void;
  /** Leave local port-forward iframe mode and reload the current target via server-side stream. */
  switchToStream?(): void;
  /** Toggle interactive DOM element picking mode on this tab. */
  setAnnotate?(enabled: boolean): void;
  /** Take over control from an active Agent immediately. */
  takeover?(reason?: SidebarBrowserTakeoverReason): void;
  /** Hand control back to the Agent after a user takeover. */
  handback?(): void;
  /** Dismiss user takeover or handoff prompt without waking the Agent. */
  dismiss?(): void;
  /** Commit an option index into the active streamed native `<select>` popup. */
  selectOption?(popupId: number, optionIndex: number): void;
  /** Dismiss the active streamed native `<select>` popup without changing its value. */
  dismissSelectPopup?(popupId?: number): void;
  /** @returns after the page, listeners and pending initialization have been released; repeated calls join disposal. */
  dispose(): Promise<void>;
}

/**
 * Create idle navigation state without a page target.
 * @returns state before any page has been requested.
 */
export function emptyBrowserFrame(): BrowserFrameState {
  return {
    target: undefined,
    address: "empty",
    loading: false,
    canGoBack: false,
    canGoForward: false,
    error: undefined,
    sandboxEnabled: undefined,
  };
}
