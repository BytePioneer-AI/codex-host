import type { BrowserWindow, Session, WebContents } from "electron";

import type {
  ExtensionWindowManager,
  NativeDownloadController,
  NativeNotificationController,
  NativeOcclusionBridge,
  NativeSidebarController,
  NativeSidebarCookieImportController,
  NativeTrayAndMenuController,
  PickDirectoryOptions,
  ShellCoreHostContext,
} from "../../shared/contracts.js";

export type ShellStatus = "starting" | "reconnecting" | "error";

export type ShellPage =
  | { kind: "onboarding" }
  | { kind: "dormant" }
  | { kind: "hibernated" }
  | { kind: "loading"; status: ShellStatus; message: string | null }
  | { kind: "web" };

export function pageAcceptsWebEvents(page: ShellPage): boolean {
  return page.kind === "loading" || page.kind === "web";
}

export function pageRelaunchShowsChooser(page: ShellPage): boolean {
  return page.kind === "dormant";
}

export function pageKeepShellAlive(page: ShellPage, stopping: boolean): boolean {
  return !stopping && page.kind === "hibernated";
}

export interface ShellPageState {
  codexDesktopInstalled: boolean;
  locale: string;
  version: string;
  platform: string;
  status: ShellStatus;
  message?: string;
  webRunning: boolean;
  webUrl?: string;
  webLoginUrl?: string;
}

export interface WebAccessInfo {
  webUrl: string;
  webLoginUrl: string;
}

export interface WindowChromeState {
  maximized: boolean;
  fullscreen: boolean;
}

export interface HomeComputerMeta {
  nodeId: string | null;
  name: string | null;
  platform: string | null;
}

export interface HostSwitchStatePayload {
  isRemote: boolean;
  homeNodeId?: string;
  homeName?: string;
  homePlatform?: string;
  homeOrigin?: string;
}

export interface PendingHostSwitch {
  origin: string;
  isHome: boolean;
  attemptId: number;
}

export type WindowThemeSource = "light" | "dark" | "system";

export type LaunchSurface = "native-shell" | "codex-desktop";

export interface PreloadBootstrapConfig {
  appOrigin: string;
  onboarding: string;
  loading: string;
  isWindows: boolean;
  isMacos: boolean;
  isMainWindow?: boolean;
  supportsNativeDownloads: boolean;
  supportsSidebarBrowser: boolean;
  sidebarBrowserVersion: number;
  zoomLadder: readonly number[];
  initialZoomPercent: number;
  initialMenuBarIconVisible?: boolean;
  bootId: string;
  homeOrigin: string | null;
  homeOriginNonce: string;
}

export interface ShellWindowLookup {
  getMainWindow(): BrowserWindow | null;
  getWindowById(windowId: string): BrowserWindow | null;
}

/**
 * Injection bundle provided by Track B (native integrations) and Track D (extension windows).
 * Any omitted capability falls back to a safe core stub so Track A can build and run standalone.
 */
export interface NativeCapabilities {
  sidebar?: NativeSidebarController;
  cookieImport?: NativeSidebarCookieImportController;
  downloads?: NativeDownloadController & {
    attachSessionFallback?: (
      session: Session,
      resolveDocumentOrigin: (webContents?: WebContents) => string | null,
      isMainHomeWeb?: (webContents?: WebContents) => boolean,
    ) => () => void;
  };
  notifications?: NativeNotificationController;
  trayAndMenu?: NativeTrayAndMenuController & {
    syncBadgeAfterWindowShow?: (wasVisible: boolean) => void;
  };
  occlusion?: NativeOcclusionBridge;
  /** Optional custom macOS/Windows foreground handoff (falls back to false). */
  allowSetForegroundAny?: () => boolean;
  /** Optional system font family lister (defaults to launcher `internal list-fonts`). */
  listSystemFonts?: () => Promise<string[]>;
  /** Optional native folder picker dialog (falls back to returning null). */
  pickDirectory?: (options?: PickDirectoryOptions) => Promise<string | null>;
  /** Optional combined disposer. */
  dispose?: () => void;
  /** Optional platform sidebar browser support flag (defaults to true when sidebar is injected). */
  supportsSidebarBrowser?: boolean;
  /** Optional native download support flag (defaults to true). */
  supportsNativeDownloads?: boolean;
  /** Optional sidebar browser bridge version (defaults to 1). */
  sidebarBrowserVersion?: number;
}

export type NativeCapabilitiesFactory = (
  host: ShellCoreHostContext,
  windows: ShellWindowLookup,
) => NativeCapabilities;

export type ExtensionWindowManagerFactory = (host: ShellCoreHostContext) => ExtensionWindowManager;

export interface ShellRuntimeOptions {
  /** Direct capabilities object or factory receiving the live ShellCoreHostContext. */
  nativeCapabilities?: NativeCapabilities | NativeCapabilitiesFactory;
  /** Direct extension window manager or factory receiving the live ShellCoreHostContext. */
  extensionWindowManager?: ExtensionWindowManager | ExtensionWindowManagerFactory;
  /** Optional override for bundled UI directory (`apps/desktop-shell/ui`). */
  uiDir?: string;
  /** Optional override for shell package version. */
  version?: string;
}
