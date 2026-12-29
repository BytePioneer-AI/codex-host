/**
 * Frozen cross-track contracts for the CodexHost Electron desktop thin shell.
 * Shared across shell core (Track A), native capabilities (Track B),
 * Rust launcher / runtime delivery (Track C), and extension floating windows (Track D).
 */

import type { BrowserElementAnnotation } from "@codexhost/shared-contracts/browser-annotation";

export const ELECTRON_PINNED_VERSION = "45.8.2";
export const SHELL_BUNDLE_ID = "com.codexhost.shell";
export const SHELL_USER_DATA_DIR_NAME = "desktop-shell-electron";

export const SHELL_READY_FILE = "desktop-shell-ready.json";
export const SHELL_INSTANCE_FILE = "desktop-shell-instance.json";
export const SHELL_ZOOM_FILE = "desktop-shell-zoom-v1.json";
export const SHELL_MENU_BAR_FILE = "desktop-shell-menu-bar-v1.json";
export const SHELL_APP_ICON_FILE = "desktop-shell-app-icon-v1.json";
export const SHELL_QUIT_CONFIRM_FILE = "desktop-shell-quit-confirm-v1.json";
export const SHELL_WINDOW_STATE_FILE = "main-window-state.json";
export const SHELL_SESSION_WINDOWS_STATE_FILE = "session-windows-state.json";
export const WEB_READY_FILE = "web-service-ready.json";
export const RUNTIME_MANIFEST_RELATIVE = "app/desktop-shell-runtime.json";
export const RUNTIME_READY_FILE = ".runtime-ready.json";
export const RUNTIME_INSTALL_LOCK_FILE = ".runtime-install.lock";

export const ENV_DATA_DIR = "CODEXHOST_DATA_DIR";
export const ENV_LAUNCHER_EXECUTABLE = "CODEXHOST_LAUNCHER_EXECUTABLE";
export const ENV_DESKTOP_SHELL_PATH = "CODEXHOST_DESKTOP_SHELL_PATH";
export const ENV_SHELL_APP_DIR = "CODEXHOST_SHELL_APP_DIR";
export const ENV_RUNTIME_CACHE_DIR = "CODEXHOST_RUNTIME_CACHE_DIR";
export const ENV_DEV_WEB_UI = "CODEXHOST_DEV_WEB_UI";

export const ZOOM_LADDER = [50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200] as const;
export const DEFAULT_ZOOM_PERCENT = 100;
export const DEFAULT_MENU_BAR_ICON_VISIBLE = true;
export const DEFAULT_WARN_BEFORE_QUIT = true;
export const APP_ICON_PRESETS = [
  "obsidian",
  "otter-white",
  "otter-wave",
  "otter-midnight",
] as const;
export type AppIconPreset = (typeof APP_ICON_PRESETS)[number];
export const DEFAULT_APP_ICON: AppIconPreset = "obsidian";
export const MENU_BAR_ICON_PRESETS = ["follow", "obsidian", "otter"] as const;
export type MenuBarIconPreset = (typeof MENU_BAR_ICON_PRESETS)[number];
export const DEFAULT_MENU_BAR_ICON: MenuBarIconPreset = "follow";
export const MAX_SESSION_WINDOWS = 12;
export const HIBERNATE_IDLE_MS = 5 * 60 * 1000;
export const RECOVERY_WINDOW_MS = 60 * 1000;
export const RECOVERY_MAX_RELOADS = 3;
export const MEMORY_DIAG_SAMPLE_INTERVAL_MS = 120 * 1000;
export const MEMORY_DIAG_MAX_SNAPSHOTS = 60;
export const IPC_MEMORY_DIAG_REQUEST = "codexhost:memory-diag-request";
export const MACOS_TRAFFIC_LIGHT_POSITION = Object.freeze({ x: 16, y: 18 });

/** Invoke command names authorized through the desktop shell IPC router. */
export const SHELL_IPC_COMMANDS = [
  "choose_surface",
  "codex_desktop_installed",
  "download_cancel",
  "download_reveal",
  "download_start",
  "ensure_web_access",
  "get_state",
  "host_switch_navigate",
  "host_switch_return_home",
  "host_switch_state",
  "list_system_fonts",
  "memory_diagnostic_report",
  "menu_bar_icon_get",
  "menu_bar_icon_set",
  "notification_get_state",
  "notification_open_settings",
  "notification_pick_sound_file",
  "notification_preview_sound",
  "notification_request_permission",
  "notification_send",
  "notification_set_badge_count",
  "notification_set_enabled",
  "notification_set_live_activity_enabled",
  "notification_set_mode",
  "notification_set_sound",
  "notification_stream_handoff",
  "notification_take_click",
  "notification_update_live_activity",
  "open_codex_desktop",
  "open_console",
  "open_web_browser",
  "resolve_host_route_dispatch",
  "retry",
  "shortcut_recording_set",
  "show_page_menu",
  "sidebar_browser_close",
  "sidebar_browser_ensure",
  "sidebar_browser_import_cancel",
  "sidebar_browser_import_find_offer",
  "sidebar_browser_import_list_sites",
  "sidebar_browser_import_list_sources",
  "sidebar_browser_import_manage",
  "sidebar_browser_import_run",
  "sidebar_browser_nav_action",
  "sidebar_browser_navigate",
  "sidebar_browser_set_annotate",
  "sidebar_browser_set_bounds",
  "startup_diagnostic_report",
  "window_allow_foreground",
  "window_chrome_state",
  "window_close",
  "window_minimize",
  "window_open_session",
  "window_set_app_icon",
  "window_set_media_activity",
  "window_set_memory_draft",
  "window_set_theme",
  "window_start_dragging",
  "window_toggle_maximize",
  "window_visibility_get",
  "window_zoom_get",
  "window_zoom_set",
  "window_zoom_step",
] as const;

export type ShellIpcCommand = (typeof SHELL_IPC_COMMANDS)[number];

/** Origin trust tiers enforced in the main process for every IPC call. */
export type OriginTier = "embedded" | "active_web" | "home_web" | "untrusted";

export interface ShellReadyRecord {
  pid: number;
  started_at_micros: string;
  executable: string;
  version: string;
}

export interface ShellInstanceRecord {
  pid: number;
  started_at_micros: string;
  port: number;
  nonce: string;
}

export interface ExtensionWindowOpenPayload {
  windowId: string;
  url: string;
  width: number;
  height: number;
  positionPath: string;
}

export interface ExtensionWindowClosePayload {
  windowId: string;
}

export type ShellActivationAction =
  | "onboarding"
  | "show"
  | "tray"
  | { route: string }
  | { extensionWindowOpen: ExtensionWindowOpenPayload }
  | { extensionWindowClose: ExtensionWindowClosePayload };

export interface ShellActivationRequest {
  nonce: string;
  action: ShellActivationAction;
}

export interface ProcessIdentityResult {
  pid: number;
  parentPid: number;
  startedAtMicros: string;
  executable: string;
}

export interface DesktopShellRuntimeManifest {
  schemaVersion: 1;
  runtimeVersion: string;
  electronVersion: string;
  target: string;
  assetName: string;
  archiveFormat: "tar.gz" | "zip";
  executableRelativePath: string;
  size: number;
  sha256: string;
  mirrors: {
    cnb?: string;
    r2?: string;
    github: string;
  };
}

export interface DesktopShellRuntimeReadyRecord {
  schemaVersion: 1;
  runtimeVersion: string;
  electronVersion: string;
  target: string;
  sha256: string;
  executableRelativePath: string;
  installedAt: string;
}

export interface ZoomStatePayload {
  percent: number;
  ladder: readonly number[];
  revision: number;
}

export interface MenuBarIconStatePayload {
  visible: boolean;
  revision: number;
}

export interface AppIconStatePayload {
  icon: AppIconPreset;
  menuBarIcon: MenuBarIconPreset;
  revision: number;
}

export interface WindowVisibilityPayload {
  hidden: boolean;
  focused: boolean;
  revision: number;
}

export interface NotificationClickPayload {
  sessionId?: string;
  roomId?: string;
}

/** A session behind the application icon badge number; the macOS Dock menu lists it. */
export interface BadgeSession {
  sessionId: string;
  title: string;
  /** Waits for an answer or approval; otherwise it finished unread. */
  waiting: boolean;
}

export type NotificationPermissionState = "granted" | "denied" | "prompt" | "unsupported";
export type NotificationMode = "banner" | "badge" | "both";
export const MACOS_NOTIFICATION_SOUNDS = ["Basso", "Glass", "Ping", "Pop", "Purr", "Tink"] as const;
export const BUILTIN_NOTIFICATION_SOUNDS = [
  "default",
  "classic",
  ...MACOS_NOTIFICATION_SOUNDS,
] as const;
export type BuiltinNotificationSound = (typeof BUILTIN_NOTIFICATION_SOUNDS)[number];
export const NOTIFICATION_SOUND_PRESETS = [
  "none",
  ...BUILTIN_NOTIFICATION_SOUNDS,
  "custom",
] as const;
export type NotificationSoundPreset = (typeof NOTIFICATION_SOUND_PRESETS)[number];
export const DEFAULT_NOTIFICATION_SOUND: NotificationSoundPreset = "default";
export const DEFAULT_NOTIFICATION_SOUND_VOLUME = 70;

export interface NotificationSoundConfig {
  sound: NotificationSoundPreset;
  soundVolume: number;
  customSoundPath: string | null;
}

export interface NotificationSoundPatch {
  sound?: NotificationSoundPreset;
  soundVolume?: number;
  customSoundPath?: string | null;
}

export interface NotificationStatePayload {
  enabled: boolean;
  permission: NotificationPermissionState;
  mode: NotificationMode;
  badgeSupported: boolean;
  soundSupported: boolean;
  /** Presets supported by the platform, with no installation paths exposed. */
  builtinSounds?: readonly { sound: BuiltinNotificationSound; available: boolean }[];
  sound: NotificationSoundPreset;
  soundVolume: number;
  customSoundPath: string | null;
  /** True on macOS 27.3+ packaged builds with native ActivityKit support. */
  liveActivitySupported?: boolean;
  /** User toggle for native macOS Live Activities (default true when supported). */
  liveActivityEnabled?: boolean;
  /** Whether macOS System Settings currently allows Live Activities for this app. */
  liveActivitySystemEnabled?: boolean;
}

export type LiveActivityPhase = "idle" | "running" | "needs_you" | "completed" | "error";

export interface LiveActivityStatePayload {
  phase: LiveActivityPhase;
  title?: string;
  subtitle?: string;
  runningCount: number;
  pendingCount: number;
  sessionId?: string;
  roomId?: string;
  hostId?: string;
  hostName?: string;
}

export interface NotificationSendPayload {
  title: string;
  body: string;
  eventId?: string | null;
  tag?: string | null;
  sessionId?: string | null;
  roomId?: string | null;
  kind?: string | null;
}

export interface NotificationStreamHandoffPayload {
  viewingSessionId?: string | null;
  viewingRoomId?: string | null;
}

export interface SidebarBrowserBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
  viewportWidth?: number;
  viewportHeight?: number;
}

export type SidebarBrowserNavAction = "back" | "forward" | "reload";

export type SidebarBrowserEvent =
  | { tabId: string; kind: "annotateState"; active: boolean }
  | { tabId: string; kind: "annotated"; annotation: BrowserElementAnnotation }
  | {
      tabId: string;
      kind: "state";
      url?: string;
      title?: string;
      loading?: boolean;
      canGoBack?: boolean;
      canGoForward?: boolean;
      error?: string;
    }
  | {
      tabId: string;
      kind: "openTab";
      url: string;
    }
  | {
      tabId: string;
      kind: "closed";
    };

const SIDEBAR_COOKIE_BROWSER_IDS = [
  "chrome",
  "arc",
  "edge",
  "brave",
  "ego-lite",
  "firefox",
  "safari",
] as const;

export type SidebarCookieBrowserId = (typeof SIDEBAR_COOKIE_BROWSER_IDS)[number];

export function isSidebarCookieBrowserId(value: unknown): value is SidebarCookieBrowserId {
  return SIDEBAR_COOKIE_BROWSER_IDS.some((id) => id === value);
}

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

export type SidebarBrowserImportManageParams =
  { readonly action: "list" } | { readonly action: "remove"; readonly site: string };

export interface DownloadStartParams {
  id: string;
  sessionId: string;
  path: string;
  suggestedName?: string | null;
}

export interface DownloadEventPayload {
  id: string;
  phase: "started" | "progress" | "completed" | "failed" | "cancelled";
  receivedBytes?: number;
  totalBytes?: number | null;
  filePath?: string;
  fileName?: string;
  error?: string;
}

export interface ExtensionHitRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Dependency injection interface wiring Track B (native integrations) and Track D (extension windows)
 * cleanly into Track A (shell core) without file overlap during parallel development.
 */
export interface NativeSidebarController {
  ensure(tabId: string, bounds: SidebarBrowserBounds, url?: string | null): Promise<void>;
  navigate(tabId: string, url: string): Promise<void>;
  setAnnotate?(tabId: string, enabled: boolean): Promise<boolean>;
  setBounds(tabId: string, bounds: SidebarBrowserBounds): Promise<void>;
  navAction(tabId: string, action: SidebarBrowserNavAction): Promise<void>;
  close(tabId: string): Promise<void>;
  closeAll(): void;
  setZoomFactor(factor: number): void;
  hasActiveTab?(): boolean;
}

export interface NativeSidebarCookieImportController {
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
  cleanupSync?(): void;
  listImported(): Promise<SidebarBrowserImportedSiteRecord[]>;
  removeImportedSite(site: string): Promise<SidebarBrowserImportedSiteRecord[]>;
  findOffer(url: string): Promise<SidebarBrowserCookieOffer | null>;
}

export interface NativeDownloadController {
  start(
    params: DownloadStartParams,
    homeOrigin: string,
    sessionCookieHeader?: string,
  ): Promise<void>;
  cancel(id: string): boolean;
  reveal(id: string): Promise<void>;
  cancelAll(): void;
  hasActiveDownloads?(): boolean;
}

export interface NativeNotificationController {
  getState(includeSounds?: boolean): Promise<NotificationStatePayload>;
  requestPermission(): Promise<NotificationPermissionState>;
  setEnabled(enabled: boolean): Promise<boolean>;
  setMode(mode: NotificationMode): Promise<NotificationMode>;
  setSound(patch: NotificationSoundPatch): Promise<NotificationSoundConfig>;
  previewSound(override?: NotificationSoundPatch): Promise<boolean>;
  pickSoundFile(): Promise<string | null>;
  setBadgeCount(count: number, sessions?: readonly BadgeSession[]): Promise<boolean>;
  setLiveActivityEnabled?(enabled: boolean): Promise<boolean>;
  endLiveActivities?(): Promise<void>;
  updateLiveActivity?(state: LiveActivityStatePayload): Promise<void>;
  send(payload: NotificationSendPayload): Promise<boolean>;
  openSettings(): Promise<void>;
  takePendingClick(): NotificationClickPayload | null;
  hasPendingClick?(): boolean;
  dispose(): void;
}

export interface NativeTrayAndMenuController {
  ensureTray(): void;
  setTrayVisible(visible: boolean): void;
  setAppIcon?(icon: AppIconPreset, menuBarIcon?: MenuBarIconPreset): void;
  updateTrayMenu(): void;
  setBadgeCount(count: number, sessions?: readonly BadgeSession[]): void;
  setShortcutRecording(windowId: string, active: boolean): void;
  showPageMenu(windowId: string, x?: number, y?: number): void;
  dismissQuitConfirm?(): void;
  dispose(): void;
}

export interface NativeOcclusionBridge {
  isOccluded(nativeWindowHandle: Buffer): boolean;
  observe(nativeWindowHandle: Buffer, onChange: (occluded: boolean) => void): () => void;
}

export interface ExtensionWindowManager {
  open(payload: ExtensionWindowOpenPayload): Promise<void>;
  close(windowId: string): Promise<void>;
  closeAll(): void;
  hasOpenWindows?(): boolean;
  getRendererPids?(): number[];
}

export interface ShellCoreHostContext {
  readonly dataDir: string;
  readonly version: string;
  readonly platform: NodeJS.Platform;
  getHomeOrigin(): string | null;
  getHomeLogin?(): string | null;
  getLauncherExecutable(): string | null;
  emitToMainRenderer(channel: string, payload: unknown): void;
  dispatchMenuCommand(commandId: string): void;
  activateMainWindow(action: "show" | "onboarding" | { route: string }): void;
  quitApp(): void;
  returnHome?(): void;
  openWebBrowser?(): Promise<void>;
  openOfficialDesktop?(): Promise<void>;
  onNotificationSettingsChanged?(record: { enabled: boolean; mode: NotificationMode }): void;
}
