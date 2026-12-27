/** Type-safe access to the Tauri desktop shell's controlled sidebar child Webview bridge. */
import type { BrowserElementAnnotation } from "@codexhost/shared-contracts/browser-annotation";
import { isLocalBrowserHostname } from "../remote/port-forward.ts";

/** CSS viewport geometry synchronized from the right sidebar slot to the native child Webview. */
export interface TauriSidebarBrowserBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly visible: boolean;
  readonly viewportWidth?: number;
  readonly viewportHeight?: number;
}

export type TauriSidebarBrowserNavAction = "back" | "forward" | "reload";

export type TauriSidebarBrowserEvent =
  | {
      readonly tabId: string;
      readonly kind: "state";
      readonly url?: string;
      readonly title?: string;
      readonly loading?: boolean;
      readonly canGoBack?: boolean;
      readonly canGoForward?: boolean;
      readonly error?: string;
    }
  | {
      readonly tabId: string;
      readonly kind: "openTab";
      readonly url: string;
    }
  | {
      readonly tabId: string;
      readonly kind: "closed";
    }
  | {
      readonly tabId: string;
      readonly kind: "annotateState";
      readonly active: boolean;
    }
  | {
      readonly tabId: string;
      readonly kind: "annotated";
      readonly annotation: BrowserElementAnnotation;
    };

export type SidebarCookieBrowserId =
  "chrome" | "arc" | "edge" | "brave" | "ego-lite" | "firefox" | "safari";

export type SidebarCookieSourceUnavailableReason =
  "windows_locked" | "safari_fda" | "linux_keyring" | "not_installed";

export type SidebarCookieSensitiveKind = "email" | "banking" | "sso";

export interface SidebarCookieBrowserProfile {
  readonly id: string;
  readonly name: string;
  readonly isDefault?: boolean;
  readonly email?: string;
  readonly siteCount?: number;
}

export interface SidebarCookieBrowserSource {
  readonly browserId: SidebarCookieBrowserId;
  readonly label: string;
  readonly available: boolean;
  readonly requiresKeychain: boolean;
  readonly unavailableReason?: SidebarCookieSourceUnavailableReason;
  readonly keychainItem?: string;
  readonly iconDataUrl?: string;
  readonly profiles: readonly SidebarCookieBrowserProfile[];
}

export interface SidebarBrowserImportSourcesResult {
  readonly platform: "darwin" | "win32" | "linux" | "other";
  readonly sources: readonly SidebarCookieBrowserSource[];
}

export type SidebarCookieSiteGroup = "recent" | "older" | "sensitive";

export interface SidebarCookieSiteSummary {
  readonly site: string;
  readonly group: SidebarCookieSiteGroup;
  readonly sensitiveKind?: SidebarCookieSensitiveKind;
  readonly cookieCount: number;
  readonly lastUsedAt: number;
  readonly alreadyImported: boolean;
}

export interface SidebarBrowserImportSitesResult {
  readonly browserId: SidebarCookieBrowserId;
  readonly profileId: string;
  readonly sites: readonly SidebarCookieSiteSummary[];
  readonly skippedGoogleCount: number;
}

export interface SidebarBrowserImportRunResult {
  readonly status:
    "imported" | "cancelled" | "keychain_denied" | "keychain_not_found" | "empty" | "failed";
  readonly importedSites: readonly string[];
  readonly importedCookieCount: number;
  readonly skippedCookieCount: number;
  readonly failedSites: readonly string[];
  readonly message?: string;
}

export interface SidebarBrowserImportedSiteRecord {
  readonly site: string;
  readonly browserId: SidebarCookieBrowserId;
  readonly browserLabel: string;
  readonly profileId: string;
  readonly profileName: string;
  readonly importedAt: number;
  readonly cookieCount: number;
}

export interface SidebarBrowserCookieOffer {
  readonly site: string;
  readonly browserId: SidebarCookieBrowserId;
  readonly browserLabel: string;
  readonly profileId: string;
  readonly profileName: string;
  readonly requiresKeychain: boolean;
  readonly keychainItem?: string;
  readonly iconDataUrl?: string;
  readonly cookieCount: number;
}

export interface SidebarBrowserCookieImportBridge {
  listSources(): Promise<SidebarBrowserImportSourcesResult>;
  listSites(
    browserId: SidebarCookieBrowserId,
    profileId: string,
  ): Promise<SidebarBrowserImportSitesResult>;
  importSites(
    browserId: SidebarCookieBrowserId,
    profileId: string,
    sites: readonly string[],
  ): Promise<SidebarBrowserImportRunResult>;
  cancel(): Promise<void>;
  listImported(): Promise<readonly SidebarBrowserImportedSiteRecord[]>;
  removeImportedSite(site: string): Promise<readonly SidebarBrowserImportedSiteRecord[]>;
  findOffer?(url: string): Promise<SidebarBrowserCookieOffer | null>;
}

/** Privileged bridge exposed only on the main CodexHost Web page by `init_script.js`. */
export interface TauriSidebarBrowserBridge {
  readonly version: number;
  ensure(tabId: string, bounds: TauriSidebarBrowserBounds, url?: string): Promise<void>;
  navigate(tabId: string, url: string): Promise<void>;
  setBounds(tabId: string, bounds: TauriSidebarBrowserBounds): Promise<void>;
  navAction(tabId: string, action: TauriSidebarBrowserNavAction): Promise<void>;
  close(tabId: string): Promise<void>;
  subscribe(listener: (event: TauriSidebarBrowserEvent) => void): () => void;
  setAnnotate?(tabId: string, enabled: boolean): Promise<boolean>;
  readonly cookieImport?: SidebarBrowserCookieImportBridge;
}

export interface CodexhostShellHost {
  readonly __codexhostShell?: {
    readonly sidebarBrowser?: Partial<TauriSidebarBrowserBridge>;
  };
  readonly __codexhostZoom?: {
    readonly subscribe?: (listener: (state: { readonly percent: number }) => void) => () => void;
  };
  readonly __codexhostWindowHidden?: boolean;
  readonly location?: { readonly hostname?: string };
}

function isCompleteCookieImportBridge(value: unknown): value is SidebarBrowserCookieImportBridge {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<SidebarBrowserCookieImportBridge>;
  return (
    typeof candidate.listSources === "function" &&
    typeof candidate.listSites === "function" &&
    typeof candidate.importSites === "function" &&
    typeof candidate.cancel === "function" &&
    typeof candidate.listImported === "function" &&
    typeof candidate.removeImportedSite === "function"
  );
}

/**
 * Return the Tauri sidebar child Webview bridge when running on a local loopback
 * main page inside a supported CodexHost Tauri desktop shell.
 */
export function getTauriSidebarBrowserBridge(
  host: CodexhostShellHost = globalThis as unknown as CodexhostShellHost,
): TauriSidebarBrowserBridge | undefined {
  const hostname = host.location?.hostname;
  if (typeof hostname === "string" && hostname !== "" && !isLocalBrowserHostname(hostname)) {
    return undefined;
  }
  const bridge = host.__codexhostShell?.sidebarBrowser;
  if (
    bridge === undefined ||
    typeof bridge.version !== "number" ||
    bridge.version < 1 ||
    typeof bridge.ensure !== "function" ||
    typeof bridge.navigate !== "function" ||
    typeof bridge.setBounds !== "function" ||
    typeof bridge.navAction !== "function" ||
    typeof bridge.close !== "function" ||
    typeof bridge.subscribe !== "function"
  ) {
    return undefined;
  }
  if (bridge.cookieImport === undefined) {
    return bridge as TauriSidebarBrowserBridge;
  }
  if (isCompleteCookieImportBridge(bridge.cookieImport)) {
    const rawFindOffer = (bridge.cookieImport as { readonly findOffer?: unknown }).findOffer;
    if (rawFindOffer === undefined || typeof rawFindOffer === "function") {
      return bridge as TauriSidebarBrowserBridge;
    }
    const cookieImport = bridge.cookieImport;
    return {
      version: bridge.version,
      ensure: bridge.ensure.bind(bridge),
      navigate: bridge.navigate.bind(bridge),
      setBounds: bridge.setBounds.bind(bridge),
      navAction: bridge.navAction.bind(bridge),
      close: bridge.close.bind(bridge),
      subscribe: bridge.subscribe.bind(bridge),
      ...(typeof bridge.setAnnotate === "function"
        ? { setAnnotate: bridge.setAnnotate.bind(bridge) }
        : {}),
      cookieImport: {
        listSources: cookieImport.listSources.bind(cookieImport),
        listSites: cookieImport.listSites.bind(cookieImport),
        importSites: cookieImport.importSites.bind(cookieImport),
        cancel: cookieImport.cancel.bind(cookieImport),
        listImported: cookieImport.listImported.bind(cookieImport),
        removeImportedSite: cookieImport.removeImportedSite.bind(cookieImport),
      },
    };
  }
  return {
    version: bridge.version,
    ensure: bridge.ensure.bind(bridge),
    navigate: bridge.navigate.bind(bridge),
    setBounds: bridge.setBounds.bind(bridge),
    navAction: bridge.navAction.bind(bridge),
    close: bridge.close.bind(bridge),
    subscribe: bridge.subscribe.bind(bridge),
    ...(typeof bridge.setAnnotate === "function"
      ? { setAnnotate: bridge.setAnnotate.bind(bridge) }
      : {}),
  };
}

/** Return the desktop-shell browser cookie import bridge when exposed and complete. */
export function getSidebarCookieImportBridge(
  host: CodexhostShellHost = globalThis as unknown as CodexhostShellHost,
): SidebarBrowserCookieImportBridge | undefined {
  return getTauriSidebarBrowserBridge(host)?.cookieImport;
}
