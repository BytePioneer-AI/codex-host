import {
  SIDEBAR_BROWSER_PATH,
  SIDEBAR_BROWSER_SESSION_PARAM,
  SIDEBAR_BROWSER_TAB_PARAM,
} from "@codexhost/shared-contracts/sidebar-browser";

export interface SidebarBrowserSocketOptions {
  readonly tab?: string;
  readonly sessionId?: string;
}

/** Both the page signaler and the tab viewers use the authenticated Web base path. */
export function sidebarBrowserSocketUrl(options?: SidebarBrowserSocketOptions): URL {
  const url = new URL(SIDEBAR_BROWSER_PATH.slice(1), document.baseURI);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  if (options?.tab !== undefined) {
    url.searchParams.set(SIDEBAR_BROWSER_TAB_PARAM, options.tab);
  }
  if (options?.sessionId !== undefined && options.sessionId !== "") {
    url.searchParams.set(SIDEBAR_BROWSER_SESSION_PARAM, options.sessionId);
  }
  return url;
}
