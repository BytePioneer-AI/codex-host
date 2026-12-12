/** Client-side detection and HTTP lookup for remote Peer local loopback port forwarding. */
import {
  SIDEBAR_BROWSER_FORWARD_PATH,
  parseSidebarBrowserForwardResponse,
  type SidebarBrowserForwardRequest,
  type SidebarBrowserForwardResponse,
} from "@codexhost/shared-contracts/sidebar-browser";

const LOCAL_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** True when the browser page itself is served from a local loopback host. */
export function isLocalBrowserHostname(hostname: string): boolean {
  return LOCAL_HOSTNAMES.has(hostname.toLowerCase());
}

/** True when the navigation target is an HTTP(S) loopback URL eligible for port forwarding. */
export function isLoopbackNavigationUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.username !== "" || parsed.password !== "") return false;
  return isLocalBrowserHostname(parsed.hostname);
}

/** Resolve the forward endpoint against `document.baseURI` so subpath deployments work. */
export function sidebarBrowserForwardUrl(): string {
  return typeof document !== "undefined"
    ? new URL(SIDEBAR_BROWSER_FORWARD_PATH.slice(1), document.baseURI).href
    : SIDEBAR_BROWSER_FORWARD_PATH;
}

/**
 * Ask the local CodexHost `web-server` whether `url` for `sessionId` can be forwarded over a
 * local loopback listener for native iframe rendering. Always degrades cleanly to `stream`.
 */
export async function requestSidebarBrowserForward(
  sessionId: string,
  url: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<SidebarBrowserForwardResponse> {
  try {
    const payload: SidebarBrowserForwardRequest = { sessionId, url };
    const response = await fetchImpl(sidebarBrowserForwardUrl(), {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      ...(signal === undefined ? {} : { signal }),
    });
    if (!response.ok) return { mode: "stream", reason: "forward-failed" };
    const parsed = parseSidebarBrowserForwardResponse(await response.json());
    return parsed ?? { mode: "stream", reason: "forward-failed" };
  } catch {
    return { mode: "stream", reason: "forward-failed" };
  }
}
