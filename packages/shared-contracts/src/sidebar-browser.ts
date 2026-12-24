import { isBrowserElementAnnotation, type BrowserElementAnnotation } from "./browser-annotation.js";

/**
 * Sidebar browser stream: a tab belongs to a browser on the CodexHost machine, and viewers receive
 * its pixels and send input over one authenticated WebSocket. `localhost` in such a tab is that
 * machine, and the stream needs no origin beyond the one serving CodexHost.
 *
 * Kept free of external dependencies and exported as `@codexhost/shared-contracts/sidebar-browser`
 * so the browser bundle does not inline the full contract package.
 */
export const SIDEBAR_BROWSER_PATH = "/api/sidebar-browser";
/** HTTP endpoint resolving whether a sidebar browser URL can be proxied/forwarded locally. */
export const SIDEBAR_BROWSER_FORWARD_PATH = "/api/sidebar-browser/forward";
/** Authenticated HTTP prefix serving controlled files downloaded inside the sidebar browser. */
export const SIDEBAR_BROWSER_DOWNLOADS_PATH = "/api/sidebar-browser/downloads";
/** Local-only HTTP endpoint syncing/clearing imported site cookies in the collaborative browser. */
export const SIDEBAR_BROWSER_COOKIES_PATH = "/api/sidebar-browser/cookies";
/** Remote event pushing updated Agent-collaborative sidebar browser tab summaries to Web clients. */
export const SIDEBAR_BROWSER_COLLAB_CHANGED_EVENT = "codexhost/sidebar-browser/collab-changed";
/** Remote RPC method listing active Agent-collaborative sidebar browser tabs on connect/reconnect. */
export const SIDEBAR_BROWSER_COLLAB_LIST_METHOD = "codexhost/sidebar-browser/collab-list";
/** Remote RPC method triggering takeover or handback on a collaborative sidebar browser tab. */
export const SIDEBAR_BROWSER_CONTROL_METHOD = "codexhost/sidebar-browser/control";
/** Query parameter naming the tab a connection attaches to. */
export const SIDEBAR_BROWSER_TAB_PARAM = "tab";
/** Query parameter naming the session owning the sidebar browser tab. */
export const SIDEBAR_BROWSER_SESSION_PARAM = "session";
export const SIDEBAR_BROWSER_MAX_URL_LENGTH = 16 * 1024;
const MAX_TAB_KEY_LENGTH = 512;
const MAX_HOST_NAME_LENGTH = 256;
const MAX_HOST_ID_LENGTH = 256;
const MAX_TEXT_LENGTH = 64 * 1024;
const MAX_VIEWPORT = 4096;
export const SIDEBAR_BROWSER_MAX_SELECT_OPTIONS = 2000;
export const SIDEBAR_BROWSER_MAX_SELECT_INDEX = 100_000;
export const SIDEBAR_BROWSER_MAX_SELECT_LABEL_LENGTH = 512;

export const SIDEBAR_BROWSER_STUN_URLS = [
  "stun:stun.douyucdn.cn:18000",
  "stun:stun.hitv.com:3478",
  "stun:stun.chat.bilibili.com:3478",
  "stun:stun.miwifi.com:3478",
  "stun:global.stun.twilio.com:3478",
  "stun:stun.cloudflare.com:3478",
] as const;

export const SIDEBAR_BROWSER_DIRECT_CONTROL = "control";
export const SIDEBAR_BROWSER_DIRECT_PING = "ping";
export const SIDEBAR_BROWSER_DIRECT_TIMEOUT_MS = 10_000;
export const SIDEBAR_BROWSER_DIRECT_HEARTBEAT_MS = 1_000;
export const SIDEBAR_BROWSER_DIRECT_IDLE_MS = 3_000;
export const SIDEBAR_BROWSER_DIRECT_MESSAGE_BYTES = 16 * 1024;
export const SIDEBAR_BROWSER_DIRECT_FRAME_BYTES = 64 * 1024 * 1024;
export const SIDEBAR_BROWSER_DIRECT_FRAGMENT_HEADER_BYTES = 20;

export function sidebarBrowserFramesChannel(tab: string): string {
  return `frames:${tab}`;
}

export interface SidebarBrowserDirectCandidate {
  readonly candidate: string;
  readonly sdpMid?: string | null;
  readonly sdpMLineIndex?: number | null;
  readonly usernameFragment?: string | null;
}

/** Known client close reasons allowed in service logs. The wire remains tolerant of other values. */
export const SIDEBAR_BROWSER_DIRECT_CANCEL_REASONS: readonly string[] = [
  "background",
  "network-changed",
  "signaling-closed",
];
export const SIDEBAR_BROWSER_DIRECT_CLIENT_FAILURE_REASONS: readonly string[] = [
  "candidate-error",
  "connection-lost",
  "control-close",
  "control-error",
  "control-send",
  "frame-decode",
  "frame-fragment",
  "frame-sequence",
  "frame-window",
  "frame-ack",
  "frames-close",
  "frames-error",
  "frames-fallback",
  "frames-open",
  "heartbeat-timeout",
  "offer-error",
  "ready-timeout",
  "signaling-error",
];

type DirectSignal =
  | {
      readonly type: "direct-candidate";
      readonly attempt: number;
      readonly candidate: SidebarBrowserDirectCandidate | null;
    }
  | { readonly type: "direct-close"; readonly attempt: number; readonly reason: string };

export type SidebarBrowserDirectClientMessage =
  | DirectSignal
  | {
      readonly type: "direct-offer";
      readonly attempt: number;
      readonly sdp: string;
      readonly restart: boolean;
    }
  | { readonly type: "direct-skipped"; readonly reason: string };

export type SidebarBrowserDirectServerMessage =
  | DirectSignal
  | {
      readonly type: "direct-hello";
      readonly peer: string;
      readonly target: string;
      readonly boot: string;
      readonly iceServers: readonly string[];
      readonly offered: boolean;
    }
  | { readonly type: "direct-answer"; readonly attempt: number; readonly sdp: string }
  | { readonly type: "direct-ready"; readonly attempt: number };

export interface SidebarBrowserAck {
  readonly type: "ack";
  readonly sequence: number;
}

export interface SidebarBrowserDirectFragment {
  readonly attempt: number;
  readonly sequence: number;
  readonly offset: number;
  readonly total: number;
  readonly payload: Uint8Array;
}

export type SidebarBrowserMouseButton = "none" | "left" | "middle" | "right";

export type SidebarBrowserControlMode = "idle" | "agent_driving" | "awaiting_user" | "user_control";
export type SidebarBrowserTakeoverReason =
  "manual_button" | "pointer_input" | "keyboard_input" | "navigation";
export type SidebarBrowserControlAction = "takeover" | "handback" | "dismiss";

export type SidebarBrowserActionKind =
  | "navigate"
  | "click"
  | "fill"
  | "type"
  | "press"
  | "hover"
  | "select"
  | "check"
  | "drag"
  | "dialog"
  | "scroll"
  | "wait"
  | "snapshot"
  | "code";

/** Target element box in the streamed page's CSS pixel viewport coordinate space. */
export interface SidebarBrowserTargetRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
}

export type SidebarBrowserControlState =
  | {
      readonly type: "control-state";
      readonly mode: "idle";
      readonly revision: number;
      readonly collabTab: boolean;
      readonly boundThreadId?: string;
      readonly boundAgentLabel?: string;
      readonly displayUrl?: string;
      readonly canHandback?: boolean;
    }
  | {
      readonly type: "control-state";
      readonly mode: "agent_driving";
      readonly revision: number;
      readonly collabTab: boolean;
      readonly threadId: string;
      readonly agentLabel: string;
      readonly actionText: string;
      readonly actionKind: SidebarBrowserActionKind;
      readonly targetRect?: SidebarBrowserTargetRect;
      readonly actionSeq: number;
      readonly startedAt: number;
    }
  | {
      readonly type: "control-state";
      readonly mode: "awaiting_user";
      readonly revision: number;
      readonly collabTab: boolean;
      readonly threadId: string;
      readonly agentLabel: string;
      readonly reason: string;
      readonly requestedAt: number;
      readonly canTakeover: true;
    }
  | {
      readonly type: "control-state";
      readonly mode: "user_control";
      readonly revision: number;
      readonly collabTab: boolean;
      readonly reason: SidebarBrowserTakeoverReason;
      readonly previousThreadId?: string;
      readonly previousAgentLabel?: string;
      readonly tookOverAt: number;
      readonly canHandback?: boolean;
      readonly canResume?: boolean;
      readonly handoffReason?: string;
    };

/** Compact summary of a collaborative sidebar browser tab for sidebar chrome and chat takeovers. */
export interface SidebarBrowserCollabTabSummary {
  readonly tabKey: string;
  readonly pageInstanceId: string;
  readonly collabTab: boolean;
  readonly createdByAgent: boolean;
  readonly boundThreadId?: string | undefined;
  readonly boundAgentLabel?: string | undefined;
  readonly controlMode: SidebarBrowserControlMode;
  readonly actionText?: string | undefined;
  readonly handoffReason?: string | undefined;
  readonly displayUrl?: string | undefined;
  readonly title: string;
  readonly updatedAt: number;
}

export type SidebarBrowserClientMessage =
  /** CSS size of the viewer's drawing area. */
  | { readonly type: "viewport"; readonly width: number; readonly height: number }
  /** Frames are sent only while some viewer is visible. */
  | { readonly type: "visible"; readonly visible: boolean; readonly touch?: boolean }
  | { readonly type: "navigate"; readonly url: string }
  | { readonly type: "annotate"; readonly enabled: boolean }
  | { readonly type: "back" | "forward" | "reload" }
  | {
      readonly type: "mouse";
      readonly action: "down" | "up" | "move";
      readonly x: number;
      readonly y: number;
      readonly button: SidebarBrowserMouseButton;
      readonly clickCount: number;
    }
  | {
      readonly type: "wheel";
      readonly x: number;
      readonly y: number;
      readonly deltaX: number;
      readonly deltaY: number;
    }
  /**
   * Keys that do not insert text (Enter, arrows, modifiers, shortcuts); text arrives as `text`.
   * The viewer's shortcut modifier is sent as `ControlOrMeta`, which the CodexHost machine maps
   * to its own (Command on macOS), and modifiers held by key events apply to mouse input.
   */
  | {
      readonly type: "key";
      readonly action: "down" | "up";
      readonly key: string;
      readonly code: string;
    }
  /** Committed text, including IME composition results and paste. */
  | { readonly type: "text"; readonly text: string }
  /** The latest presented frame; also acknowledges every earlier frame on this connection. */
  | SidebarBrowserAck
  /** Bind to a ready direct peer, or omit peer to return to the WebSocket. */
  | { readonly type: "transport"; readonly binding: number; readonly peer?: string }
  /** Explicitly take control from an active agent or hand control back. */
  | { readonly type: "control"; readonly action: SidebarBrowserControlAction }
  /** Commit an option index into the currently open native `<select>` popup. */
  | { readonly type: "select-option"; readonly id: number; readonly index: number }
  /** Dismiss the currently open native `<select>` popup without changing its value. */
  | { readonly type: "select-dismiss"; readonly id: number };

export interface SidebarBrowserState {
  readonly type: "state";
  /** Undefined until the tab has been navigated. */
  readonly url: string | undefined;
  readonly title: string;
  readonly loading: boolean;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  /** Main-frame navigation failure or an unavailable browser. */
  readonly error: string | undefined;
}

/** Editable hit area in the streamed page's CSS viewport; never includes field values. */
export interface SidebarBrowserEditableRegion {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** One visible `<option>` inside an opened native `<select>` popup. */
export interface SidebarBrowserSelectOption {
  /** Native index in `HTMLSelectElement.options`. */
  readonly index: number;
  readonly label: string;
  readonly disabled: boolean;
  /** Label of the enclosing `<optgroup>`, when present. */
  readonly group?: string;
}

/** Bounding box of the clicked `<select>` in the streamed page's CSS viewport. */
export interface SidebarBrowserSelectRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Snapshot of an active native `<select>` dropdown rendered as a viewer overlay. */
export interface SidebarBrowserSelectPopup {
  /** Monotonic popup id scoped to one tab, echoed back on commit or dismissal. */
  readonly id: number;
  readonly rect: SidebarBrowserSelectRect;
  /** Currently selected `HTMLSelectElement.selectedIndex`, or `-1` when none is selected. */
  readonly selectedIndex: number;
  readonly options: readonly SidebarBrowserSelectOption[];
}

export type SidebarBrowserDownloadState = "started" | "completed" | "failed";

/** Server-pushed status update for a file download triggered inside a streamed sidebar browser tab. */
export interface SidebarBrowserDownloadEvent {
  readonly type: "download";
  readonly downloadId: string;
  readonly tabId: string;
  readonly fileName: string;
  readonly state: SidebarBrowserDownloadState;
  readonly sizeBytes?: number;
  readonly error?: string;
}

/**
 * Global symbol key linking `ui-sidebar-browser` download lifecycle events into the host app's
 * unified `DownloadTray` without introducing cross-plugin package imports.
 */
export const SIDEBAR_BROWSER_DOWNLOAD_BRIDGE_SYMBOL = Symbol.for(
  "codexhost.sidebarBrowserDownloadBridge",
);

/** Resolved client-side lifecycle payload forwarded from a streamed sidebar browser tab. */
export interface SidebarBrowserRemoteDownloadLifecycleEvent {
  readonly downloadId: string;
  readonly tabId: string;
  readonly fileName: string;
  readonly state: SidebarBrowserDownloadState;
  readonly url: string;
  readonly sizeBytes?: number;
  readonly error?: string;
}

export type SidebarBrowserDownloadEventHandler = (
  event: SidebarBrowserRemoteDownloadLifecycleEvent,
) => void | Promise<void>;

/** The page opened a window; the viewer opens it as another tab (attaching directly when `attachOnly` is set). */
export interface SidebarBrowserOpenMessage {
  readonly type: "open";
  readonly url: string;
  /** Server-side tab key when the popup page was already adopted and kept alive on the server. */
  readonly tabKey?: string;
  /** True when the adopted popup belongs to the collaborative stream namespace. */
  readonly collabTab?: boolean;
  /** True when the viewer should attach to `tabKey` directly without sending an initial `navigate`. */
  readonly attachOnly?: boolean;
  /** True when the adopted popup was triggered while an Agent was driving the opener tab. */
  readonly createdByAgent?: boolean;
}

/** The server-side page closed itself (for example via `window.close()` after OAuth or checkout). */
export interface SidebarBrowserClosedMessage {
  readonly type: "closed";
  readonly reason?: "page_closed" | "tab_closed";
}

export type SidebarBrowserHostUnavailableReason =
  | "peer-offline"
  | "peer-disabled"
  | "peer-unsupported"
  | "peer-auth-failed"
  | "unsupported-host"
  | "peer-busy"
  | "peer-disconnected"
  | "peer-connect-failed";

export interface SidebarBrowserHostMessage {
  readonly type: "host";
  readonly scope: "local" | "remote-peer";
  readonly hostId?: string;
  readonly hostName?: string;
  /** False when Hub-level WebRTC direct transport must not be bound for this tab. */
  readonly directAllowed?: boolean;
}

export interface SidebarBrowserUnavailableMessage {
  readonly type: "unavailable";
  readonly reason: SidebarBrowserHostUnavailableReason;
  readonly hostId?: string;
  readonly hostName?: string;
  readonly retriable: boolean;
}

export type SidebarBrowserServerMessage =
  | SidebarBrowserState
  | { readonly type: "annotate-state"; readonly active: boolean }
  | { readonly type: "annotated"; readonly annotation: BrowserElementAnnotation }
  /** Replaces the touch hit areas; applies only to frames of this viewport/geometry generation. */
  | {
      readonly type: "editable";
      readonly generation: number;
      readonly regions: readonly SidebarBrowserEditableRegion[];
    }
  /** Opens or clears the proxy dropdown for a clicked native `<select>` element. */
  | {
      readonly type: "select-popup";
      readonly popup: SidebarBrowserSelectPopup | null;
    }
  | SidebarBrowserOpenMessage
  | SidebarBrowserClosedMessage
  | SidebarBrowserTransport
  | SidebarBrowserControlState
  | SidebarBrowserDownloadEvent
  | SidebarBrowserHostMessage
  | SidebarBrowserUnavailableMessage;

export type SidebarBrowserTransport =
  | { readonly type: "transport"; readonly binding: number; readonly via: "socket" }
  | {
      readonly type: "transport";
      readonly binding: number;
      readonly via: "direct";
      readonly from: number;
    };

export interface SidebarBrowserForwardRequest {
  readonly sessionId: string;
  readonly url: string;
}

export type SidebarBrowserForwardFallbackReason =
  | "not-local"
  | "not-loopback"
  | "not-remote-peer"
  | "peer-offline"
  | "peer-unsupported"
  | "forward-failed";

export type SidebarBrowserCookieSameSite = "Strict" | "Lax" | "None";

/** One cookie payload synchronized from desktop-shell into the collaborative browser context. */
export interface SidebarBrowserCookieInput {
  readonly site: string;
  readonly name: string;
  readonly value: string;
  readonly domain?: string;
  readonly hostOnly?: boolean;
  readonly path?: string;
  readonly url?: string;
  readonly secure?: boolean;
  readonly httpOnly?: boolean;
  readonly sameSite?: SidebarBrowserCookieSameSite;
  /** Unix timestamp in seconds; omit for session cookies. */
  readonly expires?: number;
}

export type SidebarBrowserCookieSyncRequest =
  | {
      readonly action: "sync";
      readonly sites: readonly string[];
      readonly cookies: readonly SidebarBrowserCookieInput[];
      readonly replace?: boolean;
    }
  | {
      readonly action: "clear";
      readonly site: string;
    };

export const SIDEBAR_BROWSER_COOKIE_MAX_SITES = 256;
export const SIDEBAR_BROWSER_COOKIE_MAX_COUNT = 4096;
const MAX_COOKIE_SITE_LENGTH = 255;
const MAX_COOKIE_NAME_LENGTH = 256;
const MAX_COOKIE_VALUE_LENGTH = 16 * 1024;
const MAX_COOKIE_PATH_LENGTH = 2048;

function isCookieSiteHostname(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, "");
  if (normalized.length === 0 || normalized.length > MAX_COOKIE_SITE_LENGTH) return false;
  if (!normalized.includes(".")) return false;
  return /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u.test(normalized) && !normalized.includes("..");
}

function normalizeCookieSite(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, "");
}

function isCookieSameSite(value: unknown): value is SidebarBrowserCookieSameSite {
  return value === "Strict" || value === "Lax" || value === "None";
}

function parseSidebarBrowserCookieInput(value: unknown): SidebarBrowserCookieInput | undefined {
  const item = record(value);
  if (!item) return undefined;
  const {
    site,
    name,
    value: cookieValue,
    domain,
    hostOnly,
    path,
    url,
    secure,
    httpOnly,
    sameSite,
    expires,
  } = item;
  if (!isCookieSiteHostname(site)) return undefined;
  if (!text(name, MAX_COOKIE_NAME_LENGTH) || name.length === 0) return undefined;
  if (!text(cookieValue, MAX_COOKIE_VALUE_LENGTH)) return undefined;
  const hasDomain = domain !== undefined;
  const hasUrl = url !== undefined;
  if (!hasDomain && !hasUrl) return undefined;
  if (hasDomain && (!text(domain, MAX_COOKIE_SITE_LENGTH) || domain.trim().length === 0)) {
    return undefined;
  }
  if (hasUrl) {
    if (!text(url, SIDEBAR_BROWSER_MAX_URL_LENGTH) || url.trim().length === 0) return undefined;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    } catch {
      return undefined;
    }
  }
  if (hostOnly !== undefined && typeof hostOnly !== "boolean") return undefined;
  if (path !== undefined && (!text(path, MAX_COOKIE_PATH_LENGTH) || !path.startsWith("/"))) {
    return undefined;
  }
  if (secure !== undefined && typeof secure !== "boolean") return undefined;
  if (httpOnly !== undefined && typeof httpOnly !== "boolean") return undefined;
  if (sameSite !== undefined && !isCookieSameSite(sameSite)) return undefined;
  if (expires !== undefined && (typeof expires !== "number" || !Number.isFinite(expires))) {
    return undefined;
  }
  return {
    site: normalizeCookieSite(site),
    name,
    value: cookieValue,
    ...(hasDomain ? { domain: domain.trim() } : {}),
    ...(hostOnly === undefined ? {} : { hostOnly }),
    ...(path === undefined ? {} : { path }),
    ...(hasUrl ? { url: url.trim() } : {}),
    ...(secure === undefined ? {} : { secure }),
    ...(httpOnly === undefined ? {} : { httpOnly }),
    ...(sameSite === undefined ? {} : { sameSite }),
    ...(expires !== undefined && expires > 0 ? { expires } : {}),
  };
}

export function parseSidebarBrowserCookieSyncRequest(
  value: unknown,
): SidebarBrowserCookieSyncRequest | undefined {
  const body = record(value);
  if (!body) return undefined;
  if (body.action === "clear") {
    if (!isCookieSiteHostname(body.site)) return undefined;
    return { action: "clear", site: normalizeCookieSite(body.site) };
  }
  if (body.action !== "sync") return undefined;
  if (
    !Array.isArray(body.sites) ||
    body.sites.length === 0 ||
    body.sites.length > SIDEBAR_BROWSER_COOKIE_MAX_SITES
  ) {
    return undefined;
  }
  if (!Array.isArray(body.cookies) || body.cookies.length > SIDEBAR_BROWSER_COOKIE_MAX_COUNT) {
    return undefined;
  }
  const sites: string[] = [];
  const siteSet = new Set<string>();
  for (const rawSite of body.sites) {
    if (!isCookieSiteHostname(rawSite)) return undefined;
    const normalized = normalizeCookieSite(rawSite);
    if (!siteSet.has(normalized)) {
      siteSet.add(normalized);
      sites.push(normalized);
    }
  }
  if (body.replace !== undefined && typeof body.replace !== "boolean") return undefined;
  const cookies: SidebarBrowserCookieInput[] = [];
  for (const rawCookie of body.cookies) {
    const parsed = parseSidebarBrowserCookieInput(rawCookie);
    if (!parsed || !siteSet.has(parsed.site)) return undefined;
    cookies.push(parsed);
  }
  return {
    action: "sync",
    sites,
    cookies,
    ...(body.replace === undefined ? {} : { replace: body.replace }),
  };
}

export type SidebarBrowserForwardScope = "local" | "remote";

export type SidebarBrowserForwardResponse =
  | {
      readonly mode: "forwarded";
      readonly localUrl: string;
      readonly displayUrl: string;
      readonly localPort: number;
      readonly remotePort: number;
      readonly remapped: boolean;
      readonly scope?: SidebarBrowserForwardScope;
      readonly hostName?: string;
    }
  | {
      readonly mode: "stream";
      readonly reason: SidebarBrowserForwardFallbackReason;
      readonly hostName?: string;
    };

const FORWARD_FALLBACK_REASONS: readonly SidebarBrowserForwardFallbackReason[] = [
  "not-local",
  "not-loopback",
  "not-remote-peer",
  "peer-offline",
  "peer-unsupported",
  "forward-failed",
];

const HOST_UNAVAILABLE_REASONS: readonly SidebarBrowserHostUnavailableReason[] = [
  "peer-offline",
  "peer-disabled",
  "peer-unsupported",
  "peer-auth-failed",
  "unsupported-host",
  "peer-busy",
  "peer-disconnected",
  "peer-connect-failed",
];

const MAX_SESSION_ID_LENGTH = 2048;

/** True when `sessionId` addresses a remote session rather than a local Hub session. */
export function isSidebarBrowserRemoteSessionId(sessionId: string | null | undefined): boolean {
  return (
    typeof sessionId === "string" &&
    (sessionId.startsWith("web-remote:") || sessionId.startsWith("remote-control:"))
  );
}

export function parseSidebarBrowserForwardRequest(
  value: unknown,
): SidebarBrowserForwardRequest | undefined {
  const body = record(value);
  if (!body) return undefined;
  const { sessionId, url } = body;
  if (!text(sessionId, MAX_SESSION_ID_LENGTH) || sessionId.trim() === "") return undefined;
  if (!text(url, SIDEBAR_BROWSER_MAX_URL_LENGTH) || url.trim() === "") return undefined;
  return { sessionId, url };
}

export function parseSidebarBrowserForwardResponse(
  value: unknown,
): SidebarBrowserForwardResponse | undefined {
  const body = record(value);
  if (!body) return undefined;
  const hostName = body.hostName;
  const validHostName =
    hostName === undefined || (text(hostName, MAX_HOST_NAME_LENGTH) && hostName.trim() !== "");
  if (!validHostName) return undefined;
  if (body.mode === "stream") {
    const reason = body.reason;
    return typeof reason === "string" &&
      (FORWARD_FALLBACK_REASONS as readonly string[]).includes(reason)
      ? {
          mode: "stream",
          reason: reason as SidebarBrowserForwardFallbackReason,
          ...(hostName === undefined ? {} : { hostName }),
        }
      : undefined;
  }
  if (body.mode === "forwarded") {
    const { localUrl, displayUrl, localPort, remotePort, remapped, scope } = body;
    const validScope = scope === undefined || scope === "local" || scope === "remote";
    return text(localUrl, SIDEBAR_BROWSER_MAX_URL_LENGTH) &&
      localUrl.length > 0 &&
      text(displayUrl, SIDEBAR_BROWSER_MAX_URL_LENGTH) &&
      displayUrl.length > 0 &&
      integer(localPort, 1, 65535) &&
      integer(remotePort, 1, 65535) &&
      typeof remapped === "boolean" &&
      validScope
      ? {
          mode: "forwarded",
          localUrl,
          displayUrl,
          localPort,
          remotePort,
          remapped,
          ...(scope === undefined ? {} : { scope }),
          ...(hostName === undefined ? {} : { hostName }),
        }
      : undefined;
  }
  return undefined;
}

export function parseSidebarBrowserHostMessage(
  value: unknown,
): SidebarBrowserHostMessage | undefined {
  const message = record(value);
  if (message?.type !== "host") return undefined;
  const { scope, hostId, hostName, directAllowed } = message;
  if (scope !== "local" && scope !== "remote-peer") return undefined;
  if (hostId !== undefined && (!text(hostId, MAX_HOST_ID_LENGTH) || hostId.trim() === "")) {
    return undefined;
  }
  if (hostName !== undefined && (!text(hostName, MAX_HOST_NAME_LENGTH) || hostName.trim() === "")) {
    return undefined;
  }
  if (directAllowed !== undefined && typeof directAllowed !== "boolean") return undefined;
  return {
    type: "host",
    scope,
    ...(hostId === undefined ? {} : { hostId }),
    ...(hostName === undefined ? {} : { hostName }),
    ...(directAllowed === undefined ? {} : { directAllowed }),
  };
}

export function parseSidebarBrowserUnavailableMessage(
  value: unknown,
): SidebarBrowserUnavailableMessage | undefined {
  const message = record(value);
  if (message?.type !== "unavailable") return undefined;
  const { reason, hostId, hostName, retriable } = message;
  if (
    typeof reason !== "string" ||
    !(HOST_UNAVAILABLE_REASONS as readonly string[]).includes(reason)
  ) {
    return undefined;
  }
  if (typeof retriable !== "boolean") return undefined;
  if (hostId !== undefined && (!text(hostId, MAX_HOST_ID_LENGTH) || hostId.trim() === "")) {
    return undefined;
  }
  if (hostName !== undefined && (!text(hostName, MAX_HOST_NAME_LENGTH) || hostName.trim() === "")) {
    return undefined;
  }
  return {
    type: "unavailable",
    reason: reason as SidebarBrowserHostUnavailableReason,
    ...(hostId === undefined ? {} : { hostId }),
    ...(hostName === undefined ? {} : { hostName }),
    retriable,
  };
}

export type SidebarBrowserFrameFormat = "jpeg" | "png";

/** Binary frame: format byte, CSS size (two uint16s), sequence (float64), generation (uint32), then image. */
export interface SidebarBrowserFrameHeader {
  readonly format: SidebarBrowserFrameFormat;
  readonly width: number;
  readonly height: number;
  readonly sequence: number;
  readonly generation: number;
}
export const SIDEBAR_BROWSER_FRAME_HEADER_BYTES = 17;

export function encodeSidebarBrowserFrameHeader(header: SidebarBrowserFrameHeader): Uint8Array {
  const bytes = new Uint8Array(SIDEBAR_BROWSER_FRAME_HEADER_BYTES);
  const view = new DataView(bytes.buffer);
  view.setUint8(0, header.format === "png" ? 1 : 0);
  view.setUint16(1, header.width);
  view.setUint16(3, header.height);
  view.setFloat64(5, header.sequence);
  view.setUint32(13, header.generation);
  return bytes;
}

export function decodeSidebarBrowserFrameHeader(bytes: ArrayBuffer): SidebarBrowserFrameHeader {
  const view = new DataView(bytes, 0, SIDEBAR_BROWSER_FRAME_HEADER_BYTES);
  return {
    format: view.getUint8(0) === 1 ? "png" : "jpeg",
    width: view.getUint16(1),
    height: view.getUint16(3),
    sequence: view.getFloat64(5),
    generation: view.getUint32(13),
  };
}

/** @returns whether the value can address one tab's page on the server. */
export function isSidebarBrowserTabKey(value: string | null): value is string {
  return value !== null && value.length <= MAX_TAB_KEY_LENGTH && /^[\w:.-]+$/u.test(value);
}

/** @returns whether the value is an opaque, path-safe download identifier. */
export function isSidebarBrowserDownloadId(value: string | null): value is string {
  return value !== null && /^[A-Za-z0-9_-]{8,128}$/u.test(value);
}

const SIDEBAR_BROWSER_DOWNLOAD_STATES: readonly SidebarBrowserDownloadState[] = [
  "started",
  "completed",
  "failed",
];

export function parseSidebarBrowserAnnotateState(
  value: unknown,
): Extract<SidebarBrowserServerMessage, { type: "annotate-state" }> | undefined {
  const message = record(value);
  return message?.type === "annotate-state" && typeof message.active === "boolean"
    ? { type: "annotate-state", active: message.active }
    : undefined;
}

export function parseSidebarBrowserAnnotated(
  value: unknown,
): Extract<SidebarBrowserServerMessage, { type: "annotated" }> | undefined {
  const message = record(value);
  return message?.type === "annotated" && isBrowserElementAnnotation(message.annotation)
    ? { type: "annotated", annotation: message.annotation }
    : undefined;
}

export function parseSidebarBrowserDownloadEvent(
  value: unknown,
): SidebarBrowserDownloadEvent | undefined {
  const message = record(value);
  if (message?.type !== "download") return undefined;
  const { downloadId, tabId, fileName, state, sizeBytes, error } = message;
  if (
    typeof downloadId !== "string" ||
    !isSidebarBrowserDownloadId(downloadId) ||
    !text(tabId, MAX_TAB_KEY_LENGTH) ||
    tabId === "" ||
    !text(fileName, 512) ||
    fileName === "" ||
    typeof state !== "string" ||
    !(SIDEBAR_BROWSER_DOWNLOAD_STATES as readonly string[]).includes(state)
  ) {
    return undefined;
  }
  if (sizeBytes !== undefined && !integer(sizeBytes, 0)) return undefined;
  if (error !== undefined && !text(error, 1024)) return undefined;
  return {
    type: "download",
    downloadId,
    tabId,
    fileName,
    state: state as SidebarBrowserDownloadState,
    ...(sizeBytes === undefined ? {} : { sizeBytes }),
    ...(error === undefined ? {} : { error }),
  };
}

const finite = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
const text = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length <= max;
const integer = (value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number =>
  finite(value, min, max) && Number.isInteger(value);
const directId = (value: unknown): value is string => text(value, 128) && /^[\w-]+$/u.test(value);
const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

export function isSidebarBrowserStunUrl(value: unknown): value is string {
  return (
    typeof value === "string" && /^stun:(?:[a-z\d.-]+|\[[a-f\d:.]+\])(?::\d{1,5})?$/iu.test(value)
  );
}

function parseDirectSignal(
  message: Record<string, unknown>,
  attempt: number,
): DirectSignal | undefined {
  if (message.type === "direct-close" && directId(message.reason))
    return { type: message.type, attempt, reason: message.reason };
  if (message.type !== "direct-candidate") return undefined;
  if (message.candidate === null) return { type: message.type, attempt, candidate: null };
  const candidate = record(message.candidate);
  if (!candidate) return undefined;
  const { candidate: line, sdpMid, sdpMLineIndex, usernameFragment } = candidate;
  const optionalText = (value: unknown): value is string | null | undefined =>
    value == null || text(value, 256);
  if (
    !text(line, 4096) ||
    !line.startsWith("candidate:") ||
    /[\r\n]/u.test(line) ||
    !optionalText(sdpMid) ||
    !optionalText(usernameFragment) ||
    (sdpMLineIndex != null && !integer(sdpMLineIndex, 0, 65535))
  )
    return undefined;
  return {
    type: message.type,
    attempt,
    candidate: {
      candidate: line,
      ...(sdpMid === undefined ? {} : { sdpMid }),
      ...(sdpMLineIndex === undefined ? {} : { sdpMLineIndex }),
      ...(usernameFragment === undefined ? {} : { usernameFragment }),
    },
  };
}

export function parseSidebarBrowserDirectClientMessage(
  value: unknown,
): SidebarBrowserDirectClientMessage | undefined {
  const message = record(value);
  if (!message) return undefined;
  if (message.type === "direct-skipped" && directId(message.reason))
    return { type: message.type, reason: message.reason };
  const { attempt, sdp, restart } = message;
  if (!integer(attempt, 1, 0xffffffff)) return undefined;
  if (
    message.type === "direct-offer" &&
    text(sdp, MAX_TEXT_LENGTH) &&
    sdp.length > 0 &&
    typeof restart === "boolean"
  )
    return { type: message.type, attempt, sdp, restart };
  return parseDirectSignal(message, attempt);
}

export function parseSidebarBrowserDirectServerMessage(
  value: unknown,
): SidebarBrowserDirectServerMessage | undefined {
  const message = record(value);
  if (!message) return undefined;
  if (message.type === "direct-hello") {
    const { peer, target, boot, iceServers, offered } = message;
    return directId(peer) &&
      directId(target) &&
      directId(boot) &&
      typeof offered === "boolean" &&
      Array.isArray(iceServers) &&
      iceServers.every(isSidebarBrowserStunUrl)
      ? { type: message.type, peer, target, boot, iceServers, offered }
      : undefined;
  }
  const { attempt, sdp } = message;
  if (!integer(attempt, 1, 0xffffffff)) return undefined;
  if (message.type === "direct-ready") return { type: message.type, attempt };
  if (message.type === "direct-answer" && text(sdp, MAX_TEXT_LENGTH) && sdp.length > 0)
    return { type: message.type, attempt, sdp };
  return parseDirectSignal(message, attempt);
}

export function parseSidebarBrowserTransport(value: unknown): SidebarBrowserTransport | undefined {
  const message = record(value);
  if (message?.type !== "transport" || !integer(message.binding, 1)) return undefined;
  const { binding } = message;
  if (message.via === "socket") return { type: "transport", binding, via: "socket" };
  if (message.via === "direct" && integer(message.from, 1))
    return { type: "transport", binding, via: "direct", from: message.from };
  return undefined;
}

export function parseSidebarBrowserOpenMessage(
  value: unknown,
): SidebarBrowserOpenMessage | undefined {
  const message = record(value);
  if (message?.type !== "open") return undefined;
  const { url, tabKey, collabTab, attachOnly, createdByAgent } = message;
  if (!text(url, SIDEBAR_BROWSER_MAX_URL_LENGTH)) return undefined;
  if (tabKey !== undefined && (typeof tabKey !== "string" || !isSidebarBrowserTabKey(tabKey))) {
    return undefined;
  }
  if (collabTab !== undefined && typeof collabTab !== "boolean") return undefined;
  if (attachOnly !== undefined && typeof attachOnly !== "boolean") return undefined;
  if (createdByAgent !== undefined && typeof createdByAgent !== "boolean") return undefined;
  if (attachOnly === true) {
    if (tabKey === undefined) return undefined;
  } else if (url.length === 0) {
    return undefined;
  }
  return {
    type: "open",
    url,
    ...(tabKey === undefined ? {} : { tabKey }),
    ...(collabTab === undefined ? {} : { collabTab }),
    ...(attachOnly === undefined ? {} : { attachOnly }),
    ...(createdByAgent === undefined ? {} : { createdByAgent }),
  };
}

export function parseSidebarBrowserClosedMessage(
  value: unknown,
): SidebarBrowserClosedMessage | undefined {
  const message = record(value);
  if (message?.type !== "closed") return undefined;
  const { reason } = message;
  if (reason !== undefined && reason !== "page_closed" && reason !== "tab_closed") {
    return undefined;
  }
  return {
    type: "closed",
    ...(reason === undefined ? {} : { reason }),
  };
}

export function parseSidebarBrowserAck(value: unknown): SidebarBrowserAck | undefined {
  const message = record(value);
  return message?.type === "ack" && integer(message.sequence, 1)
    ? { type: "ack", sequence: message.sequence }
    : undefined;
}

export function encodeSidebarBrowserDirectAck(sequence: number): string {
  return JSON.stringify({ type: "ack", sequence } satisfies SidebarBrowserAck);
}

export function decodeSidebarBrowserDirectAck(text: string): SidebarBrowserAck | undefined {
  try {
    return parseSidebarBrowserAck(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function validFragment({
  attempt,
  sequence,
  offset,
  total,
  payload,
}: SidebarBrowserDirectFragment): boolean {
  return (
    integer(attempt, 1, 0xffffffff) &&
    integer(sequence, 1) &&
    integer(total, SIDEBAR_BROWSER_FRAME_HEADER_BYTES + 1, SIDEBAR_BROWSER_DIRECT_FRAME_BYTES) &&
    integer(offset, 0, total - 1) &&
    payload.byteLength > 0 &&
    payload.byteLength <=
      SIDEBAR_BROWSER_DIRECT_MESSAGE_BYTES - SIDEBAR_BROWSER_DIRECT_FRAGMENT_HEADER_BYTES &&
    offset + payload.byteLength <= total
  );
}

/** Big endian: uint32 attempt, float64 sequence, uint32 offset, uint32 total, then frame bytes. */
export function encodeSidebarBrowserDirectFragment(
  fragment: SidebarBrowserDirectFragment,
): Uint8Array<ArrayBuffer> {
  if (!validFragment(fragment)) throw new RangeError("Invalid direct frame fragment");
  const bytes = new Uint8Array(
    SIDEBAR_BROWSER_DIRECT_FRAGMENT_HEADER_BYTES + fragment.payload.byteLength,
  );
  const view = new DataView(bytes.buffer);
  view.setUint32(0, fragment.attempt);
  view.setFloat64(4, fragment.sequence);
  view.setUint32(12, fragment.offset);
  view.setUint32(16, fragment.total);
  bytes.set(fragment.payload, SIDEBAR_BROWSER_DIRECT_FRAGMENT_HEADER_BYTES);
  return bytes;
}

export function decodeSidebarBrowserDirectFragment(
  bytes: ArrayBuffer | Uint8Array,
): SidebarBrowserDirectFragment | undefined {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (
    data.byteLength <= SIDEBAR_BROWSER_DIRECT_FRAGMENT_HEADER_BYTES ||
    data.byteLength > SIDEBAR_BROWSER_DIRECT_MESSAGE_BYTES
  )
    return undefined;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const fragment: SidebarBrowserDirectFragment = {
    attempt: view.getUint32(0),
    sequence: view.getFloat64(4),
    offset: view.getUint32(12),
    total: view.getUint32(16),
    payload: data.subarray(SIDEBAR_BROWSER_DIRECT_FRAGMENT_HEADER_BYTES),
  };
  return validFragment(fragment) ? fragment : undefined;
}

const SIDEBAR_BROWSER_ACTION_KINDS: readonly SidebarBrowserActionKind[] = [
  "navigate",
  "click",
  "fill",
  "type",
  "press",
  "hover",
  "select",
  "check",
  "drag",
  "dialog",
  "scroll",
  "wait",
  "snapshot",
  "code",
];

const SIDEBAR_BROWSER_TAKEOVER_REASONS: readonly SidebarBrowserTakeoverReason[] = [
  "manual_button",
  "pointer_input",
  "keyboard_input",
  "navigation",
];

function parseSidebarBrowserTargetRect(value: unknown): SidebarBrowserTargetRect | undefined {
  const rect = record(value);
  if (!rect) return undefined;
  const { x, y, width, height, viewportWidth, viewportHeight } = rect;
  if (
    !finite(x, -MAX_VIEWPORT * 4, MAX_VIEWPORT * 4) ||
    !finite(y, -MAX_VIEWPORT * 4, MAX_VIEWPORT * 4) ||
    !finite(width, 0, MAX_VIEWPORT * 4) ||
    !finite(height, 0, MAX_VIEWPORT * 4) ||
    !finite(viewportWidth, 1, MAX_VIEWPORT * 4) ||
    !finite(viewportHeight, 1, MAX_VIEWPORT * 4)
  ) {
    return undefined;
  }
  return { x, y, width, height, viewportWidth, viewportHeight };
}

export function parseSidebarBrowserControlState(
  value: unknown,
): SidebarBrowserControlState | undefined {
  const message = record(value);
  if (message?.type !== "control-state") return undefined;
  const { mode, revision, collabTab } = message;
  if (!integer(revision, 0) || typeof collabTab !== "boolean") return undefined;
  const optionalBoundedString = (candidate: unknown, max: number): string | undefined | null => {
    if (candidate === undefined) return undefined;
    return text(candidate, max) ? candidate : null;
  };
  const optionalBoolean = (candidate: unknown): boolean | undefined | null => {
    if (candidate === undefined) return undefined;
    return typeof candidate === "boolean" ? candidate : null;
  };
  if (mode === "idle") {
    const boundThreadId = optionalBoundedString(message.boundThreadId, 1024);
    const boundAgentLabel = optionalBoundedString(message.boundAgentLabel, 256);
    const displayUrl = optionalBoundedString(message.displayUrl, SIDEBAR_BROWSER_MAX_URL_LENGTH);
    const canHandback = optionalBoolean(message.canHandback);
    if (
      boundThreadId === null ||
      boundAgentLabel === null ||
      displayUrl === null ||
      canHandback === null
    ) {
      return undefined;
    }
    return {
      type: "control-state",
      mode: "idle",
      revision,
      collabTab,
      ...(boundThreadId === undefined ? {} : { boundThreadId }),
      ...(boundAgentLabel === undefined ? {} : { boundAgentLabel }),
      ...(displayUrl === undefined ? {} : { displayUrl }),
      ...(canHandback === undefined ? {} : { canHandback }),
    };
  }
  if (mode === "agent_driving") {
    const { threadId, agentLabel, actionText, actionKind, actionSeq, startedAt } = message;
    if (
      !text(threadId, 1024) ||
      threadId === "" ||
      !text(agentLabel, 256) ||
      agentLabel === "" ||
      !text(actionText, 1024) ||
      typeof actionKind !== "string" ||
      !(SIDEBAR_BROWSER_ACTION_KINDS as readonly string[]).includes(actionKind) ||
      !integer(actionSeq, 0) ||
      !integer(startedAt, 0)
    ) {
      return undefined;
    }
    let targetRect: SidebarBrowserTargetRect | undefined;
    if (message.targetRect !== undefined) {
      targetRect = parseSidebarBrowserTargetRect(message.targetRect);
      if (!targetRect) return undefined;
    }
    return {
      type: "control-state",
      mode: "agent_driving",
      revision,
      collabTab,
      threadId,
      agentLabel,
      actionText,
      actionKind: actionKind as SidebarBrowserActionKind,
      ...(targetRect === undefined ? {} : { targetRect }),
      actionSeq,
      startedAt,
    };
  }
  if (mode === "awaiting_user") {
    const { threadId, agentLabel, reason, requestedAt, canTakeover } = message;
    if (
      !text(threadId, 1024) ||
      threadId === "" ||
      !text(agentLabel, 256) ||
      agentLabel === "" ||
      !text(reason, 512) ||
      reason.trim() === "" ||
      !integer(requestedAt, 0) ||
      canTakeover !== true
    ) {
      return undefined;
    }
    return {
      type: "control-state",
      mode: "awaiting_user",
      revision,
      collabTab,
      threadId,
      agentLabel,
      reason,
      requestedAt,
      canTakeover: true,
    };
  }
  if (mode === "user_control") {
    const { reason, tookOverAt } = message;
    const previousThreadId = optionalBoundedString(message.previousThreadId, 1024);
    const previousAgentLabel = optionalBoundedString(message.previousAgentLabel, 256);
    const canHandback = optionalBoolean(message.canHandback);
    const canResume = optionalBoolean(message.canResume);
    const handoffReason = optionalBoundedString(message.handoffReason, 512);
    if (
      typeof reason !== "string" ||
      !(SIDEBAR_BROWSER_TAKEOVER_REASONS as readonly string[]).includes(reason) ||
      !integer(tookOverAt, 0) ||
      previousThreadId === null ||
      previousAgentLabel === null ||
      canHandback === null ||
      canResume === null ||
      handoffReason === null
    ) {
      return undefined;
    }
    return {
      type: "control-state",
      mode: "user_control",
      revision,
      collabTab,
      reason: reason as SidebarBrowserTakeoverReason,
      ...(previousThreadId === undefined ? {} : { previousThreadId }),
      ...(previousAgentLabel === undefined ? {} : { previousAgentLabel }),
      tookOverAt,
      ...(canHandback === undefined ? {} : { canHandback }),
      ...(canResume === undefined ? {} : { canResume }),
      ...(handoffReason === undefined ? {} : { handoffReason }),
    };
  }
  return undefined;
}

export function parseSidebarBrowserSelectPopup(
  value: unknown,
): { readonly type: "select-popup"; readonly popup: SidebarBrowserSelectPopup | null } | undefined {
  const message = record(value);
  if (message?.type !== "select-popup") return undefined;
  if (message.popup === null) return { type: "select-popup", popup: null };
  const popup = record(message.popup);
  if (!popup) return undefined;
  const { id, selectedIndex, options } = popup;
  const rect = record(popup.rect);
  if (
    !integer(id, 1) ||
    !integer(selectedIndex, -1, SIDEBAR_BROWSER_MAX_SELECT_INDEX) ||
    !rect ||
    !finite(rect.x, -MAX_VIEWPORT * 4, MAX_VIEWPORT * 4) ||
    !finite(rect.y, -MAX_VIEWPORT * 4, MAX_VIEWPORT * 4) ||
    !finite(rect.width, 0, MAX_VIEWPORT * 4) ||
    !finite(rect.height, 0, MAX_VIEWPORT * 4) ||
    !Array.isArray(options) ||
    options.length === 0 ||
    options.length > SIDEBAR_BROWSER_MAX_SELECT_OPTIONS
  ) {
    return undefined;
  }
  const parsedOptions: SidebarBrowserSelectOption[] = [];
  for (const rawOption of options) {
    const opt = record(rawOption);
    if (!opt) return undefined;
    if (
      !integer(opt.index, 0, SIDEBAR_BROWSER_MAX_SELECT_INDEX) ||
      !text(opt.label, SIDEBAR_BROWSER_MAX_SELECT_LABEL_LENGTH) ||
      typeof opt.disabled !== "boolean" ||
      (opt.group !== undefined && !text(opt.group, SIDEBAR_BROWSER_MAX_SELECT_LABEL_LENGTH))
    ) {
      return undefined;
    }
    parsedOptions.push({
      index: opt.index,
      label: opt.label,
      disabled: opt.disabled,
      ...(opt.group === undefined ? {} : { group: opt.group }),
    });
  }
  return {
    type: "select-popup",
    popup: {
      id,
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      selectedIndex,
      options: parsedOptions,
    },
  };
}

/**
 * Validate one viewer message before it reaches the browser.
 * @returns the message, or undefined when malformed or out of range.
 */
export function parseSidebarBrowserClientMessage(
  value: unknown,
): SidebarBrowserClientMessage | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const message = value as Record<string, unknown>;
  switch (message.type) {
    case "viewport":
      return finite(message.width, 1, MAX_VIEWPORT) && finite(message.height, 1, MAX_VIEWPORT)
        ? { type: "viewport", width: message.width, height: message.height }
        : undefined;
    case "visible":
      return typeof message.visible === "boolean" &&
        (message.touch === undefined || typeof message.touch === "boolean")
        ? {
            type: "visible",
            visible: message.visible,
            ...(message.touch === undefined ? {} : { touch: message.touch }),
          }
        : undefined;
    case "annotate":
      return typeof message.enabled === "boolean"
        ? { type: "annotate", enabled: message.enabled }
        : undefined;
    case "navigate":
      return text(message.url, SIDEBAR_BROWSER_MAX_URL_LENGTH)
        ? { type: "navigate", url: message.url }
        : undefined;
    case "back":
    case "forward":
    case "reload":
      return { type: message.type };
    case "ack":
      return parseSidebarBrowserAck(message);
    case "transport":
      if (!integer(message.binding, 1)) return undefined;
      if (message.peer === undefined) return { type: "transport", binding: message.binding };
      return directId(message.peer)
        ? { type: "transport", binding: message.binding, peer: message.peer }
        : undefined;
    case "control":
      return message.action === "takeover" ||
        message.action === "handback" ||
        message.action === "dismiss"
        ? { type: "control", action: message.action }
        : undefined;
    case "select-option":
      return integer(message.id, 1) && integer(message.index, 0, SIDEBAR_BROWSER_MAX_SELECT_INDEX)
        ? { type: "select-option", id: message.id, index: message.index }
        : undefined;
    case "select-dismiss":
      return integer(message.id, 1) ? { type: "select-dismiss", id: message.id } : undefined;
    case "mouse": {
      const action = message.action;
      const button = message.button;
      return (action === "down" || action === "up" || action === "move") &&
        (button === "none" || button === "left" || button === "middle" || button === "right") &&
        finite(message.x, -MAX_VIEWPORT, MAX_VIEWPORT) &&
        finite(message.y, -MAX_VIEWPORT, MAX_VIEWPORT) &&
        finite(message.clickCount, 0, 3)
        ? {
            type: "mouse",
            action,
            x: message.x,
            y: message.y,
            button,
            clickCount: message.clickCount,
          }
        : undefined;
    }
    case "wheel":
      return finite(message.x, -MAX_VIEWPORT, MAX_VIEWPORT) &&
        finite(message.y, -MAX_VIEWPORT, MAX_VIEWPORT) &&
        finite(message.deltaX, -10_000, 10_000) &&
        finite(message.deltaY, -10_000, 10_000)
        ? {
            type: "wheel",
            x: message.x,
            y: message.y,
            deltaX: message.deltaX,
            deltaY: message.deltaY,
          }
        : undefined;
    case "key":
      return (message.action === "down" || message.action === "up") &&
        text(message.key, 32) &&
        message.key !== "" &&
        text(message.code, 32)
        ? {
            type: "key",
            action: message.action,
            key: message.key,
            code: message.code,
          }
        : undefined;
    case "text":
      return text(message.text, MAX_TEXT_LENGTH) && message.text !== ""
        ? { type: "text", text: message.text }
        : undefined;
    default:
      return undefined;
  }
}
