import {
  createUsageStatisticsPage,
  type RendererUsageStatisticsHostsProvider,
  type RendererUsageStatisticsRequest,
} from "../console/pages/usage-statistics.js";
import type { AnnualReportShareTransport } from "../console/annual-report/dialog.js";
import { consoleMessages } from "../console/messages.js";
import { createRemoteConnectionsPage } from "./remote-connections-page.js";
import { createMobileWebPage, type RendererMobileWebClient } from "./mobile-web-page.js";
import { createAboutSettingsPage } from "./about-page.js";
import { createUpdatesSettingsPage } from "./updates-page.js";
import type { RendererUpdatePageCache } from "./update-cache.js";
import type { RemoteConnectionsControl } from "../remote-connections-control.js";
import type {
  ReleaseAnnouncementAcknowledgeParams,
  ReleaseAnnouncementGetParams,
  ReleaseAnnouncementGetResult,
  UpdateCancelRestartWhenIdleResult,
  UpdateCheckParams,
  UpdateCheckResult,
  UpdatePreferences,
  UpdatePreferencesSetParams,
  UpdateReleaseHistoryParams,
  UpdateReleaseHistoryResult,
  UpdateRestartWhenIdleParams,
  UpdateRestartWhenIdleResult,
  UpdateStartParams,
  UpdateStartResult,
  UpdateStatusResult,
  WebConnectDevicesRequestParams,
  WebConnectDevicesRequestResult,
  WebOpenParams,
} from "@codexhost/shared-contracts";
import type {
  UpdateRecoveryDismissResult,
  UpdateRecoverySnapshot,
} from "../renderer-update-client.js";

import {
  createRendererSettingsPageRegistry,
  type RendererSettingsPageDefinition,
  type RendererSettingsPageRegistry,
} from "./core.js";
import {
  DEFAULT_RENDERER_SETTINGS_MESSAGES,
  type RendererSettingsMessages,
} from "./localization.js";
import {
  createConnectionsSettingsPage,
  type RendererConnectionDiagnostics,
} from "./connections-page.js";
import {
  createRendererAcpAgentsClient,
  type RendererAcpAgentsClient,
} from "../acp-registry-client.js";
import {
  createSessionImportSettingsPage,
  type RendererSessionImportClient,
  type RendererImportedThreadOpener,
} from "./session-import-page.js";
import { createAppearanceSettingsPage } from "./appearance-page.js";
import {
  createDesktopExtensionsSettingsPage,
  type RendererDesktopExtensionsClient,
} from "./desktop-extensions-page.js";
import type { RendererSettingsPluginPagesSource } from "./desktop-extension-settings-pages.js";
import type { LoadedSessionsClient } from "./loaded-sessions-table.js";
import {
  createAccountsSettingsPage,
  type AccountsSettingsPageOptions,
  type RendererCodexAccountClient,
} from "./accounts-page.js";
import { createDelegationSettingsPage, type RendererDelegationClient } from "./delegation-page.js";
import {
  createHarnessSchedulesPage,
  type HarnessSchedulesPageOptions,
} from "./harness-schedules-page.js";

export type {
  RendererConnectionAgentSnapshot,
  RendererConnectionCodexSnapshot,
  RendererConnectionDiagnostics,
  RendererConnectionHostSnapshot,
  RendererConnectionSnapshot,
} from "./connections-page.js";

import { CODEXHOST_GITHUB_REPOSITORY_URL, type GitHubStarClient } from "./github-star-control.js";

export { CODEXHOST_GITHUB_REPOSITORY_URL };
export const CODEXHOST_RELEASES_URL = `${CODEXHOST_GITHUB_REPOSITORY_URL}/releases`;
export const CODEXHOST_RELEASES_LATEST_URL = `${CODEXHOST_RELEASES_URL}/latest`;
export const CODEXHOST_ISSUES_URL = `${CODEXHOST_GITHUB_REPOSITORY_URL}/issues`;
export const CODEXHOST_NPM_MANUAL_UPDATE_COMMAND = "npm install -g @codexhost/cli@latest";

export const DEFAULT_RENDERER_SETTINGS_PAGE_IDS = [
  "connections",
  "desktop-extensions",
  "mobile-web",
  "remote-connections",
  "accounts",
  "delegation",
  "session-import",
  "usage-statistics",
  "appearance",
  "updates",
  "about",
] as const;

export type DefaultRendererSettingsPageId = (typeof DEFAULT_RENDERER_SETTINGS_PAGE_IDS)[number];

/** Maps removed settings page IDs to their current host page for deep-link compatibility. */
export function resolveLegacyRendererSettingsPageId(pageId: string): string {
  return pageId === "sponsor" ? "about" : pageId;
}

export interface RendererUpdateClient extends GitHubStarClient {
  checkUpdate(params?: UpdateCheckParams): Promise<UpdateCheckResult | null>;
  listReleaseHistory?(params?: UpdateReleaseHistoryParams): Promise<UpdateReleaseHistoryResult>;
  startUpdate(params?: UpdateStartParams): Promise<UpdateStartResult>;
  readUpdateStatus(): Promise<UpdateStatusResult>;
  restartWhenIdle?(params?: UpdateRestartWhenIdleParams): Promise<UpdateRestartWhenIdleResult>;
  cancelRestartWhenIdle?(): Promise<UpdateCancelRestartWhenIdleResult>;
  readUpdateRecovery?(): Promise<UpdateRecoverySnapshot | null>;
  dismissUpdateRecovery?(): Promise<UpdateRecoveryDismissResult>;
  readUpdatePreferences?(): Promise<UpdatePreferences>;
  setUpdatePreferences?(params: UpdatePreferencesSetParams): Promise<UpdatePreferences>;
  getReleaseAnnouncement?(
    params?: ReleaseAnnouncementGetParams,
  ): Promise<ReleaseAnnouncementGetResult | null>;
  acknowledgeReleaseAnnouncement?(params: ReleaseAnnouncementAcknowledgeParams): Promise<void>;
  /** Opens the local codexhost console; absent on Hosts that cannot. */
  openConsole?(): Promise<unknown>;
  openWeb?(input?: WebOpenParams): Promise<unknown>;
  requestWebConnectDevices?(
    input: WebConnectDevicesRequestParams,
  ): Promise<WebConnectDevicesRequestResult>;
  /** Opens or brings forward the CodexHost desktop window; local Host only. */
  openDesktopShell?(): Promise<unknown>;
}

function consoleSection(
  document: Document,
  messages: RendererSettingsMessages,
  client: RendererUpdateClient | null,
): HTMLElement | null {
  if (!client?.openConsole) return null;
  const openConsole = client.openConsole.bind(client);
  const row = document.createElement("div");
  row.className = "settings-about-link-row settings-about-link-row--action";
  const text = document.createElement("div");
  text.className = "settings-about-link-row__text";
  const title = document.createElement("span");
  title.className = "settings-about-link-row__title";
  title.textContent = messages.aboutConsoleTitle;
  const copy = document.createElement("p");
  copy.className = "settings-about-link-row__desc";
  copy.textContent = messages.aboutConsole;
  const status = document.createElement("p");
  status.className = "settings-update-error";
  status.setAttribute("role", "status");
  status.hidden = true;
  text.append(title, copy, status);
  const button = document.createElement("button");
  button.type = "button";
  button.className = "settings-command-button settings-command-button--secondary";
  button.textContent = messages.aboutConsoleOpen;
  button.addEventListener("click", () => {
    button.disabled = true;
    button.textContent = messages.aboutConsoleOpening;
    status.hidden = true;
    void openConsole()
      .catch((error: unknown) => {
        status.textContent = `${messages.aboutConsoleFailed}: ${error instanceof Error ? error.message : String(error)}`;
        status.hidden = false;
      })
      .finally(() => {
        button.disabled = false;
        button.textContent = messages.aboutConsoleOpen;
      });
  });
  row.append(text, button);
  return row;
}

function aboutPage(
  messages: RendererSettingsMessages,
  getClient: () => RendererUpdateClient | null = () => null,
): RendererSettingsPageDefinition {
  return createAboutSettingsPage(messages, getClient, {
    repositoryUrl: CODEXHOST_GITHUB_REPOSITORY_URL,
    releasesUrl: CODEXHOST_RELEASES_URL,
    issuesUrl: CODEXHOST_ISSUES_URL,
    createConsoleRow: consoleSection,
  });
}

function updatesPage(
  messages: RendererSettingsMessages,
  getClient: () => RendererUpdateClient | null,
  updateCache?: RendererUpdatePageCache,
): RendererSettingsPageDefinition {
  return createUpdatesSettingsPage(
    messages,
    getClient,
    {
      releasesUrl: CODEXHOST_RELEASES_URL,
      releasesLatestUrl: CODEXHOST_RELEASES_LATEST_URL,
      npmManualCommand: CODEXHOST_NPM_MANUAL_UPDATE_COMMAND,
    },
    updateCache,
  );
}

const unavailableHostRequest: RendererUsageStatisticsRequest = () =>
  Promise.reject(new Error("Local Host connection is unavailable"));

export function createDefaultRendererSettingsPages(
  messages: RendererSettingsMessages = DEFAULT_RENDERER_SETTINGS_MESSAGES,
  getUpdateClient: () => RendererUpdateClient | null = () => null,
  getDiagnostics: () => RendererConnectionDiagnostics | null = () => null,
  getAccountClient: () => RendererCodexAccountClient | null = () => null,
  getSessionImportClient: (hostId?: string) => RendererSessionImportClient | null = () => null,
  openImportedThread: RendererImportedThreadOpener | null = () =>
    Promise.reject(new Error("Imported Thread navigation is unavailable")),
  getLoadedSessionsClient: () => LoadedSessionsClient | null = () => null,
  getRemoteConnections: () => RemoteConnectionsControl | null = () => null,
  requestUsageStatistics: RendererUsageStatisticsRequest = unavailableHostRequest,
  usageStatisticsHosts?: RendererUsageStatisticsHostsProvider,
  harnessSchedules?: HarnessSchedulesPageOptions,
  getDesktopExtensionsClient: () => RendererDesktopExtensionsClient | null = () => null,
  pluginPages?: RendererSettingsPluginPagesSource,
  getDelegationClient: () => RendererDelegationClient | null = () => null,
  getMobileWebClient: () => RendererMobileWebClient | null = getUpdateClient,
  accountsOptions?: AccountsSettingsPageOptions,
  updateCache?: RendererUpdatePageCache,
  annualReportShareTransport?: AnnualReportShareTransport,
  getAcpAgentsClient?: (hostId?: string) => RendererAcpAgentsClient | null,
): readonly RendererSettingsPageDefinition[] {
  const resolveAcpAgentsClient: (hostId?: string) => RendererAcpAgentsClient | null =
    getAcpAgentsClient ??
    (requestUsageStatistics !== unavailableHostRequest
      ? (hostId?: string) => {
          const targetHost = hostId ?? "local";
          if (targetHost !== "local" && !usageStatisticsHosts) {
            return null;
          }
          return createRendererAcpAgentsClient(requestUsageStatistics, targetHost);
        }
      : () => null);
  return Object.freeze([
    createConnectionsSettingsPage(
      messages,
      getDiagnostics,
      undefined,
      getRemoteConnections,
      resolveAcpAgentsClient,
    ),
    createDesktopExtensionsSettingsPage(messages, getDesktopExtensionsClient, pluginPages),
    createMobileWebPage(messages, getMobileWebClient),
    createRemoteConnectionsPage(messages, getRemoteConnections),
    createAccountsSettingsPage(messages, getAccountClient, getDiagnostics, accountsOptions),
    createDelegationSettingsPage(messages, getDiagnostics, getDelegationClient),
    ...(harnessSchedules ? [createHarnessSchedulesPage(messages, harnessSchedules)] : []),
    createSessionImportSettingsPage(
      messages,
      getSessionImportClient,
      openImportedThread,
      getDiagnostics,
    ),
    createUsageStatisticsPage(
      consoleMessages(messages.locale),
      requestUsageStatistics,
      messages.locale,
      usageStatisticsHosts,
      annualReportShareTransport,
    ),
    createAppearanceSettingsPage(messages, getLoadedSessionsClient, () => {
      const client = getUpdateClient();
      return client?.openDesktopShell?.bind(client);
    }),
    updatesPage(messages, getUpdateClient, updateCache),
    aboutPage(messages, getUpdateClient),
  ]);
}

export function createDefaultRendererSettingsRegistry(
  messages: RendererSettingsMessages = DEFAULT_RENDERER_SETTINGS_MESSAGES,
  getUpdateClient: () => RendererUpdateClient | null = () => null,
  getDiagnostics: () => RendererConnectionDiagnostics | null = () => null,
  getAccountClient: () => RendererCodexAccountClient | null = () => null,
  getSessionImportClient: (hostId?: string) => RendererSessionImportClient | null = () => null,
  openImportedThread?: RendererImportedThreadOpener,
  requestUsageStatistics?: RendererUsageStatisticsRequest,
  usageStatisticsHosts?: RendererUsageStatisticsHostsProvider,
  getDesktopExtensionsClient?: () => RendererDesktopExtensionsClient | null,
  getDelegationClient?: () => RendererDelegationClient | null,
): RendererSettingsPageRegistry {
  return createRendererSettingsPageRegistry(
    createDefaultRendererSettingsPages(
      messages,
      getUpdateClient,
      getDiagnostics,
      getAccountClient,
      getSessionImportClient,
      openImportedThread,
      undefined,
      undefined,
      requestUsageStatistics,
      usageStatisticsHosts,
      undefined,
      getDesktopExtensionsClient,
      undefined,
      getDelegationClient,
    ),
  );
}

export type { AccountsSettingsPageOptions, RendererCodexAccountClient } from "./accounts-page.js";
export type { RendererAcpAgentsClient } from "../acp-registry-client.js";
export type { RendererDelegationClient } from "./delegation-page.js";
export type { RendererDesktopExtensionsClient } from "./desktop-extensions-page.js";
