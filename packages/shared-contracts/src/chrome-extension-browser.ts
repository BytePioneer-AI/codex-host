/**
 * Browser-safe contracts shared between CodexHost Web Server, Host Runtime, Web UI,
 * and the CodexHost Chrome Extension Native Messaging bridge.
 */

export const CHROME_EXTENSION_ID = "mniknjoaimaimpacmacicpikllaidnfo";
export const CHROME_EXTENSION_NATIVE_HOST_NAME = "dev.codexhost.browser";
export const CHROME_EXTENSION_TAB_KEY_PREFIX = "chrome:";

export const CHROME_EXTENSION_STATUS_METHOD = "codexhost/chrome-extension/status";
export const CHROME_EXTENSION_REGISTER_METHOD = "codexhost/chrome-extension/register";
export const CHROME_EXTENSION_SETUP_METHOD = "codexhost/chrome-extension/setup";
export const CHROME_EXTENSION_REVEAL_METHOD = "codexhost/chrome-extension/reveal";
export const CHROME_EXTENSION_SET_DEFAULT_METHOD = "codexhost/chrome-extension/set-default";
export const CHROME_EXTENSION_SET_IDLE_DETACH_METHOD = "codexhost/chrome-extension/set-idle-detach";
export const CHROME_EXTENSION_USE_IN_SESSION_METHOD = "codexhost/chrome-extension/use-in-session";
export const CHROME_EXTENSION_PING_METHOD = "codexhost/chrome-extension/ping";
export const CHROME_EXTENSION_CHANGED_EVENT = "codexhost/chrome-extension/changed";

export const CHROME_EXTENSION_IDLE_DETACH_MODES = ["immediate", "60s", "5m", "manual"] as const;
export type ChromeExtensionIdleDetachMode = (typeof CHROME_EXTENSION_IDLE_DETACH_MODES)[number];
export const DEFAULT_CHROME_EXTENSION_IDLE_DETACH_MODE: ChromeExtensionIdleDetachMode = "60s";

export function isChromeExtensionIdleDetachMode(
  value: unknown,
): value is ChromeExtensionIdleDetachMode {
  return value === "immediate" || value === "60s" || value === "5m" || value === "manual";
}

export function resolveChromeExtensionIdleDetachMs(
  mode: ChromeExtensionIdleDetachMode,
): number | null {
  switch (mode) {
    case "immediate":
      return 300;
    case "60s":
      return 60_000;
    case "5m":
      return 5 * 60_000;
    case "manual":
      return null;
  }
}

export function formatChromeExtensionTabKey(instanceId: string, tabId: number): string {
  return `${CHROME_EXTENSION_TAB_KEY_PREFIX}${instanceId}:${String(tabId)}`;
}

export function parseChromeExtensionTabKey(
  tabKey: string,
): { readonly instanceId: string; readonly tabId: number } | undefined {
  if (!tabKey.startsWith(CHROME_EXTENSION_TAB_KEY_PREFIX)) return undefined;
  const rest = tabKey.slice(CHROME_EXTENSION_TAB_KEY_PREFIX.length);
  const sep = rest.lastIndexOf(":");
  if (sep <= 0 || sep >= rest.length - 1) return undefined;
  const instanceId = rest.slice(0, sep);
  const rawTabId = rest.slice(sep + 1);
  if (!/^\d+$/u.test(rawTabId)) return undefined;
  const tabId = Number(rawTabId);
  if (!Number.isSafeInteger(tabId) || tabId <= 0) return undefined;
  return { instanceId, tabId };
}

export function isChromeExtensionTabKey(tabKey: string): boolean {
  return parseChromeExtensionTabKey(tabKey) !== undefined;
}

export interface ChromeExtensionSharedTabSummary {
  readonly tabKey: string;
  readonly instanceId: string;
  readonly tabId: number;
  readonly url: string;
  readonly title: string;
  readonly attached: boolean;
  readonly inGroup: boolean;
  readonly active: boolean;
}

export interface ChromeExtensionInstanceSummary {
  readonly instanceId: string;
  readonly browserId: string;
  readonly browserName: string;
  readonly browserVersion: string;
  readonly profileName: string;
  readonly extensionVersion: string;
  readonly extensionId: string;
  readonly hostPid: number | null;
  readonly connectedAt: number;
  readonly lastPingLatencyMs: number | null;
  readonly activeTabs: number;
  readonly sharedTabs: readonly ChromeExtensionSharedTabSummary[];
  readonly isDefault: boolean;
}

export interface ChromeExtensionManifestTargetStatus {
  readonly browserId: string;
  readonly browserName: string;
  readonly installed: boolean;
  readonly registered: boolean;
  readonly manifestPath: string;
}

export type ChromeExtensionErrorCode =
  "binary_not_found" | "manifest_write_failed" | "registration_failed";

export interface ChromeExtensionRegistrationResult {
  readonly ok: boolean;
  readonly nativeHostPath: string | null;
  readonly extensionId: string;
  readonly hostName: string;
  readonly registeredBrowsers: readonly string[];
  readonly targets: readonly ChromeExtensionManifestTargetStatus[];
  readonly errorCode?: ChromeExtensionErrorCode | undefined;
  readonly error?: string | undefined;
}

export interface ChromeExtensionSetupResult {
  readonly ok: boolean;
  readonly registration: ChromeExtensionRegistrationResult;
  readonly extensionDirectory: string | null;
  readonly openedExtensionsPage: boolean;
  readonly revealedFolder: boolean;
  readonly errorCode?: ChromeExtensionErrorCode | undefined;
  readonly error?: string | undefined;
}

export interface ChromeExtensionStatusSnapshot {
  readonly ipcListening: boolean;
  readonly ipcEndpoint: string | null;
  readonly extensionId: string;
  readonly hostName: string;
  readonly extensionDirectory: string | null;
  readonly defaultInstanceId: string | null;
  readonly idleDetachMode: ChromeExtensionIdleDetachMode;
  readonly instances: readonly ChromeExtensionInstanceSummary[];
  readonly sharedTabs: readonly ChromeExtensionSharedTabSummary[];
  readonly registration: ChromeExtensionRegistrationResult | null;
}

export interface ChromeExtensionUseInSessionResult {
  readonly ok: boolean;
  readonly delivered: boolean;
  readonly error?: string | undefined;
}
