import {
  ANNUAL_REPORT_PROMPT_ACKNOWLEDGE_METHOD,
  ANNUAL_REPORT_PROMPT_GET_METHOD,
  annualReportPromptGetResultSchema,
} from "@codexhost/shared-contracts";
import type { RendererUsageStatisticsRequest } from "./console/pages/usage-statistics.js";
import {
  openAnnualReportPromptDialog,
  openStandaloneAnnualReportDialog,
  type AnnualReportOverlayControl,
} from "./console/annual-report/prompt-dialog.js";
import type { RendererUsageStatisticsHostsProvider } from "./console/usage/usage-hosts.js";
import type { RemoteConnectionsControl } from "./remote-connections-control.js";
import type { LoadedSessionsClient } from "./settings/loaded-sessions-table.js";
import type { HarnessSchedulesPageOptions } from "./settings/harness-schedules-page.js";
import { RendererMethodUnavailableError } from "./renderer-request-sender.js";
import { readCodexLocaleSettings, type CodexLocaleSettings } from "./codex-locale-adapter.js";
import {
  rendererSettingsMessages,
  resolveRendererSettingsLocale,
  type RendererSettingsLocale,
} from "./settings/localization.js";
import {
  createDesktopExtensionPluginPagesSource,
  type RendererSettingsPluginPagesSource,
} from "./settings/desktop-extension-settings-pages.js";
import type { RendererMobileWebClient } from "./settings/mobile-web-page.js";
import {
  createDefaultRendererSettingsPages,
  type RendererConnectionDiagnostics,
  type RendererCodexAccountClient,
  type RendererDelegationClient,
  type RendererDesktopExtensionsClient,
  type RendererUpdateClient,
} from "./settings/pages.js";
import type {
  RendererSessionImportClient,
  RendererImportedThreadOpener,
} from "./settings/session-import-page.js";
import { installRendererSettingsShell, type RendererSettingsShell } from "./settings/shell.js";
import {
  openReleaseAnnouncementDialog,
  type ReleaseAnnouncementDialogHandle,
} from "./settings/release-announcement-dialog.js";
import {
  installRendererSettingsRailTrigger,
  type RendererSettingsRailTriggerControl,
} from "./settings/trigger.js";
import {
  installRendererGitHubStarSidebarCard,
  type RendererGitHubStarSidebarCardControl,
} from "./settings/github-star-sidebar-card.js";
import {
  createUpdateFallbackBanner,
  type UpdateFallbackBannerControl,
} from "./settings/update-fallback-banner.js";

const UPDATE_CHECK_TIMEOUT_MS = 5_000;
const ANNOUNCEMENT_CHECK_TIMEOUT_MS = 20_000;
const ANNUAL_PROMPT_RETRY_DELAY_MS = 3_500;
const UPDATE_RETRY_DELAYS_MS = [1_000, 3_000, 10_000, 30_000] as const;
const UPDATE_PERIODIC_REFRESH_MS = 15 * 60_000;
const PLUGIN_PAGES_SYNC_INTERVAL_MS = 5_000;
const CODEX_ACCOUNT_RELOAD_DELAY_MS = 300;

type SubscribableDesktopExtensionsClient = RendererDesktopExtensionsClient & {
  subscribeHostExtensionsChanged?: (listener: () => void) => (() => void) | undefined;
};

export interface RendererSettingsUpdateState {
  readonly updateAvailable: boolean;
  readonly updateReadyVersion: string | null;
  readonly latestVersion: string | null;
}

export interface RendererSettingsLifecycleOptions {
  harnessSchedules?: HarnessSchedulesPageOptions;
  getUpdateClient?(): RendererUpdateClient | null;
  getConnectionDiagnostics?(): RendererConnectionDiagnostics | null;
  getAccountClient?(): RendererCodexAccountClient | null;
  getDelegationClient?(): RendererDelegationClient | null;
  getSessionImportClient?(hostId?: string): RendererSessionImportClient | null;
  getLoadedSessionsClient?(): LoadedSessionsClient | null;
  getDesktopExtensionsClient?(): RendererDesktopExtensionsClient | null;
  getMobileWebClient?(): RendererMobileWebClient | null;
  getRemoteConnections?(): RemoteConnectionsControl | null;
  requestUsageStatistics?: RendererUsageStatisticsRequest;
  /** Machines the usage statistics page may read besides the local Host. */
  usageStatisticsHosts?: RendererUsageStatisticsHostsProvider;
  openImportedThread?: RendererImportedThreadOpener;
  onLocaleChange?(locale: RendererSettingsLocale): void;
  onOpenChange?(open: boolean): void;
  onUpdateStateChange?(state: RendererSettingsUpdateState): void;
}

export interface RendererSettingsLifecycleControl {
  readonly locale: RendererSettingsLocale;
  readonly updateState: RendererSettingsUpdateState;
  openSettings(pageId?: "updates", opener?: HTMLElement): boolean;
  close(): void;
  refresh(): boolean;
  dispose(): void;
}

export function installRendererSettingsLifecycle(
  ownerWindow: Window = window,
  options: RendererSettingsLifecycleOptions = {},
): RendererSettingsLifecycleControl {
  const lifecycleController = new AbortController();
  let locale = resolveRendererSettingsLocale(ownerWindow.navigator.languages);
  let shell: RendererSettingsShell | null = null;
  let pluginPages: RendererSettingsPluginPagesSource | null = null;
  let trigger: RendererSettingsRailTriggerControl | null = null;
  let starSidebarCard: RendererGitHubStarSidebarCardControl | null = null;
  let localeRequest: Promise<void> | null = null;
  let checkedUpdateClient: RendererUpdateClient | null = null;
  let retryUpdateClient: RendererUpdateClient | null = null;
  let updateRetryTimer: number | null = null;
  let updatePeriodicTimer: number | null = null;
  let updateRetryAttempt = 0;
  let updateCheckGeneration = 0;
  let updateAvailable = false;
  let updateReadyVersion: string | null = null;
  let updateLatestVersion: string | null = null;
  let triggerMounted = false;
  let updateBannerDismissed = false;
  let updateFallbackBanner: UpdateFallbackBannerControl | null = null;
  let announcementChecked = false;
  let announcementShown = false;
  let announcementSettled = false;
  let activeAnnouncementDialog: ReleaseAnnouncementDialogHandle | null = null;
  let annualPromptChecked = false;
  let annualPromptShown = false;
  let annualPromptRetryTimer: number | null = null;
  let activeAnnualPromptDialog: AnnualReportOverlayControl | null = null;
  let activeAnnualReportDialog: AnnualReportOverlayControl | null = null;
  let settingsOpen = false;
  let pluginPagesSyncTimer: number | null = null;
  let pluginPagesSyncGeneration = 0;
  let pluginPagesSyncInFlight = false;
  let pluginPagesSyncPending = false;
  let pluginPagesSubscribedClient: RendererDesktopExtensionsClient | null = null;
  let pluginPagesExtensionsUnsubscribe: (() => void) | null = null;
  let openGeneration = 0;
  let codexReloadTimer: number | null = null;
  let disposed = false;

  const clearCodexReloadTimer = (): void => {
    if (codexReloadTimer === null) return;
    ownerWindow.clearTimeout(codexReloadTimer);
    codexReloadTimer = null;
  };

  const handleCodexLiveAccountMutated = (): void => {
    if (disposed || codexReloadTimer !== null) return;
    codexReloadTimer = ownerWindow.setTimeout(() => {
      codexReloadTimer = null;
      if (disposed) return;
      ownerWindow.location.reload();
    }, CODEX_ACCOUNT_RELOAD_DELAY_MS);
  };

  const currentUpdateState = (): RendererSettingsUpdateState => ({
    updateAvailable,
    updateReadyVersion,
    latestVersion: updateLatestVersion,
  });

  const syncUpdateFallbackBanner = (): void => {
    if (disposed || !updateAvailable || triggerMounted || settingsOpen || updateBannerDismissed) {
      updateFallbackBanner?.hide();
      return;
    }
    updateFallbackBanner?.show({
      messages: rendererSettingsMessages(locale),
      updateReadyVersion,
      latestVersion: updateLatestVersion,
    });
  };

  const openSettings = (pageId?: "updates", opener?: HTMLElement): boolean => {
    if (disposed || !shell?.supported) return false;
    if (shell.open) {
      return pageId ? shell.navigateToPage(pageId) : true;
    }
    const resolvedOpener = opener?.isConnected
      ? opener
      : (trigger?.root?.querySelector<HTMLButtonElement>("button") ?? undefined);
    return shell.openSettings(resolvedOpener, pageId);
  };

  const clearPluginPagesSync = (): void => {
    pluginPagesSyncGeneration += 1;
    pluginPagesSyncInFlight = false;
    pluginPagesSyncPending = false;
    pluginPagesExtensionsUnsubscribe?.();
    pluginPagesExtensionsUnsubscribe = null;
    pluginPagesSubscribedClient = null;
    if (pluginPagesSyncTimer === null) return;
    ownerWindow.clearTimeout(pluginPagesSyncTimer);
    pluginPagesSyncTimer = null;
  };

  const ensurePluginPagesSubscription = (
    targetPluginPages: RendererSettingsPluginPagesSource,
    generation: number,
    client: RendererDesktopExtensionsClient | null | undefined,
  ): void => {
    const nextClient = client ?? null;
    if (nextClient === pluginPagesSubscribedClient) return;
    pluginPagesExtensionsUnsubscribe?.();
    pluginPagesExtensionsUnsubscribe = null;
    pluginPagesSubscribedClient = nextClient;
    const subscribe = (nextClient as SubscribableDesktopExtensionsClient | null)
      ?.subscribeHostExtensionsChanged;
    if (typeof subscribe !== "function") return;
    const unsubscribe = subscribe.call(nextClient, () => {
      if (
        disposed ||
        !settingsOpen ||
        generation !== pluginPagesSyncGeneration ||
        pluginPages !== targetPluginPages
      ) {
        return;
      }
      if (pluginPagesSyncInFlight) {
        pluginPagesSyncPending = true;
        return;
      }
      if (pluginPagesSyncTimer !== null) {
        ownerWindow.clearTimeout(pluginPagesSyncTimer);
        pluginPagesSyncTimer = null;
      }
      syncPluginPages(targetPluginPages, generation);
    });
    if (typeof unsubscribe === "function") {
      pluginPagesExtensionsUnsubscribe = unsubscribe;
    }
  };

  const scheduleNextPluginPagesSync = (
    targetPluginPages: RendererSettingsPluginPagesSource,
    generation: number,
  ): void => {
    if (
      disposed ||
      !settingsOpen ||
      generation !== pluginPagesSyncGeneration ||
      pluginPages !== targetPluginPages ||
      pluginPagesSyncTimer !== null
    ) {
      return;
    }
    pluginPagesSyncTimer = ownerWindow.setTimeout(() => {
      pluginPagesSyncTimer = null;
      syncPluginPages(targetPluginPages, generation);
    }, PLUGIN_PAGES_SYNC_INTERVAL_MS);
  };

  const syncPluginPages = (
    targetPluginPages: RendererSettingsPluginPagesSource,
    generation: number,
  ): void => {
    if (
      disposed ||
      !settingsOpen ||
      generation !== pluginPagesSyncGeneration ||
      pluginPagesSyncInFlight ||
      pluginPages !== targetPluginPages
    ) {
      return;
    }
    const client = options.getDesktopExtensionsClient?.();
    ensurePluginPagesSubscription(targetPluginPages, generation, client);
    if (ownerWindow.document?.visibilityState === "hidden") {
      scheduleNextPluginPagesSync(targetPluginPages, generation);
      return;
    }
    if (!client?.listHostExtensions) return;
    pluginPagesSyncInFlight = true;
    let stopPolling = false;
    void client
      .listHostExtensions()
      .then((result) => {
        if (disposed || !settingsOpen || generation !== pluginPagesSyncGeneration) return;
        targetPluginPages.syncInstalledExtensions?.(
          result.extensions,
          result.configuration.revision,
        );
      })
      .catch((error: unknown) => {
        if (error instanceof RendererMethodUnavailableError) {
          stopPolling = true;
        }
      })
      .finally(() => {
        if (generation !== pluginPagesSyncGeneration) return;
        pluginPagesSyncInFlight = false;
        const rerun = pluginPagesSyncPending;
        pluginPagesSyncPending = false;
        if (stopPolling) return;
        if (rerun) {
          syncPluginPages(targetPluginPages, generation);
          return;
        }
        scheduleNextPluginPagesSync(targetPluginPages, generation);
      });
  };

  const mount = (): {
    shell: RendererSettingsShell;
    trigger: RendererSettingsRailTriggerControl;
  } => {
    const messages = rendererSettingsMessages(locale);
    const schedules = options.harnessSchedules;
    const getDesktopExtensionsClient = options.getDesktopExtensionsClient ?? (() => null);
    const nextPluginPages = createDesktopExtensionPluginPagesSource({
      messages,
      getHost: () => ownerWindow.__codexhostDesktopExtensionsV1 ?? null,
      getClient: getDesktopExtensionsClient,
    });
    const definitions = createDefaultRendererSettingsPages(
      messages,
      options.getUpdateClient ?? (() => null),
      options.getConnectionDiagnostics ?? (() => null),
      options.getAccountClient ?? (() => null),
      options.getSessionImportClient ?? (() => null),
      async (threadId, signal, hostId) => {
        if (!options.openImportedThread) {
          throw new Error("Imported Thread navigation is unavailable");
        }
        await options.openImportedThread(threadId, signal, hostId);
        if (!disposed && !signal.aborted) shell?.close();
      },
      options.getLoadedSessionsClient ?? (() => null),
      options.getRemoteConnections ?? (() => null),
      options.requestUsageStatistics,
      options.usageStatisticsHosts,
      schedules
        ? {
            openSchedules: async (signal) => {
              await schedules.openSchedules(signal);
              if (!disposed && !signal.aborted) shell?.close();
            },
          }
        : undefined,
      getDesktopExtensionsClient,
      nextPluginPages,
      options.getDelegationClient ?? (() => null),
      options.getMobileWebClient ?? options.getUpdateClient ?? (() => null),
      { onCodexLiveAccountMutated: handleCodexLiveAccountMutated },
    );
    const nextShell = installRendererSettingsShell(definitions, messages, ownerWindow.document, {
      pluginPages: nextPluginPages,
      onOpenChange(open) {
        settingsOpen = open;
        trigger?.setSelected(open);
        clearPluginPagesSync();
        if (open) {
          syncPluginPages(nextPluginPages, pluginPagesSyncGeneration);
        }
        syncUpdateFallbackBanner();
        options.onOpenChange?.(open);
      },
    });
    const nextTrigger = installRendererSettingsRailTrigger({
      available: nextShell.supported,
      messages,
      ownerDocument: ownerWindow.document,
      onOpen(opener, pageId) {
        // Like a native destination, the current page ignores repeat activation.
        if (shell?.open) return;
        const generation = ++openGeneration;
        void refreshLocale().then(() => {
          if (disposed || generation !== openGeneration) return;
          const currentOpener = opener.isConnected
            ? opener
            : (trigger?.root?.querySelector<HTMLButtonElement>("button") ?? undefined);
          shell?.openSettings(currentOpener, pageId);
        });
      },
    });
    nextTrigger.setUpdateAvailable(updateAvailable);
    nextTrigger.setUpdateReadyVersion?.(updateReadyVersion);
    shell = nextShell;
    pluginPages = nextPluginPages;
    trigger = nextTrigger;
    triggerMounted = Boolean(nextTrigger.root?.isConnected);
    syncUpdateFallbackBanner();
    return { shell: nextShell, trigger: nextTrigger };
  };

  const applyLanguageState = (nextLocale: RendererSettingsLocale, preserveOpen: boolean): void => {
    if (disposed) return;
    if (locale === nextLocale) return;

    const reopen = preserveOpen && shell?.open === true;
    const activePageId = shell?.activePageId;
    locale = nextLocale;
    settingsOpen = false;
    clearPluginPagesSync();
    trigger?.dispose();
    shell?.dispose();
    pluginPages?.dispose?.();
    trigger = null;
    shell = null;
    pluginPages = null;
    const mounted = mount();
    starSidebarCard?.setMessages(rendererSettingsMessages(locale));
    syncUpdateFallbackBanner();
    options.onLocaleChange?.(locale);

    if (reopen) {
      const opener = mounted.trigger.root?.querySelector<HTMLButtonElement>("button") ?? undefined;
      mounted.shell.openSettings(opener, activePageId);
    }
  };

  const applyLocaleSettings = (settings: CodexLocaleSettings, preserveOpen: boolean): void => {
    applyLanguageState(resolveRendererSettingsLocale([settings.preferredLocale]), preserveOpen);
  };

  const refreshLocale = (): Promise<void> => {
    if (localeRequest) return localeRequest;
    const request = readCodexLocaleSettings({
      ownerWindow,
      signal: lifecycleController.signal,
    })
      .then((settings) => {
        applyLocaleSettings(settings, false);
      })
      .catch(() => {
        // The synchronously selected browser locale remains the safe fallback.
      })
      .finally(() => {
        if (localeRequest === request) localeRequest = null;
      });
    localeRequest = request;
    return request;
  };

  const clearUpdateRetry = (): void => {
    if (updateRetryTimer === null) return;
    ownerWindow.clearTimeout(updateRetryTimer);
    updateRetryTimer = null;
  };

  const clearUpdatePeriodicRefresh = (): void => {
    if (updatePeriodicTimer === null) return;
    ownerWindow.clearTimeout(updatePeriodicTimer);
    updatePeriodicTimer = null;
  };

  const scheduleUpdatePeriodicRefresh = (client: RendererUpdateClient): void => {
    clearUpdatePeriodicRefresh();
    if (disposed) return;
    updatePeriodicTimer = ownerWindow.setTimeout(() => {
      updatePeriodicTimer = null;
      if (disposed || options.getUpdateClient?.() !== client) return;
      if (ownerWindow.document?.visibilityState === "hidden") {
        scheduleUpdatePeriodicRefresh(client);
        return;
      }
      checkedUpdateClient = null;
      refreshUpdateIndicator();
    }, UPDATE_PERIODIC_REFRESH_MS);
  };

  const scheduleUpdateRetry = (client: RendererUpdateClient): void => {
    if (disposed || updateRetryTimer !== null) return;
    const delay = UPDATE_RETRY_DELAYS_MS[updateRetryAttempt];
    if (delay === undefined) {
      updateRetryAttempt = 0;
      scheduleUpdatePeriodicRefresh(client);
      return;
    }
    checkedUpdateClient = null;
    updateRetryAttempt += 1;
    updateRetryTimer = ownerWindow.setTimeout(() => {
      updateRetryTimer = null;
      if (disposed || options.getUpdateClient?.() !== client) return;
      refreshUpdateIndicator();
    }, delay);
  };

  const checkUpdateWithTimeout = (client: RendererUpdateClient) =>
    new Promise<Awaited<ReturnType<RendererUpdateClient["checkUpdate"]>>>((resolve, reject) => {
      const timeout = ownerWindow.setTimeout(
        () => reject(new Error("Update indicator check timed out")),
        UPDATE_CHECK_TIMEOUT_MS,
      );
      void client.checkUpdate().then(
        (result) => {
          ownerWindow.clearTimeout(timeout);
          resolve(result);
        },
        (error: unknown) => {
          ownerWindow.clearTimeout(timeout);
          reject(error);
        },
      );
    });

  const refreshUpdateIndicator = (): void => {
    const client = options.getUpdateClient?.() ?? null;
    if (!client || checkedUpdateClient === client) return;
    if (retryUpdateClient !== client) {
      clearUpdateRetry();
      clearUpdatePeriodicRefresh();
      retryUpdateClient = client;
      updateRetryAttempt = 0;
    } else if (updateRetryTimer !== null) {
      return;
    }
    checkedUpdateClient = client;
    const generation = ++updateCheckGeneration;
    void checkUpdateWithTimeout(client)
      .then((result) => {
        if (disposed || generation !== updateCheckGeneration) return;
        const prevUpdateAvailable = updateAvailable;
        const prevUpdateReadyVersion = updateReadyVersion;
        const prevUpdateLatestVersion = updateLatestVersion;
        // A release the npm registry has not synced yet is offered once it can be installed.
        // Background staging failures still alert the user that a newer version is available.
        updateAvailable =
          (result?.updateAvailable ?? false) &&
          (result?.installationAvailable === true ||
            result?.error != null ||
            result?.backgroundPhase === "failed");
        updateReadyVersion =
          updateAvailable &&
          result?.stagedVersion &&
          result.stagedVersion === result.latestVersion &&
          result.backgroundPhase === "ready"
            ? result.stagedVersion
            : null;
        updateLatestVersion = updateAvailable ? (result?.latestVersion ?? null) : null;
        trigger?.setUpdateAvailable(updateAvailable);
        trigger?.setUpdateReadyVersion?.(updateReadyVersion);
        if (updateAvailable && !triggerMounted && trigger) {
          triggerMounted = trigger.refresh();
        }
        syncUpdateFallbackBanner();
        if (
          prevUpdateAvailable !== updateAvailable ||
          prevUpdateReadyVersion !== updateReadyVersion ||
          prevUpdateLatestVersion !== updateLatestVersion
        ) {
          options.onUpdateStateChange?.(currentUpdateState());
        }
        if (result === null) {
          updateRetryAttempt = 0;
          clearUpdateRetry();
          clearUpdatePeriodicRefresh();
          return;
        }
        if (result.error === null) {
          updateRetryAttempt = 0;
          clearUpdateRetry();
          scheduleUpdatePeriodicRefresh(client);
          return;
        }
        scheduleUpdateRetry(client);
      })
      .catch(() => {
        if (disposed || generation !== updateCheckGeneration || checkedUpdateClient !== client) {
          return;
        }
        scheduleUpdateRetry(client);
      });
  };

  const settleReleaseAnnouncement = (): void => {
    if (disposed || announcementSettled) return;
    announcementSettled = true;
    checkAnnualReportPrompt();
  };

  const checkReleaseAnnouncement = (): void => {
    if (disposed || announcementChecked || announcementShown) return;
    const client = options.getUpdateClient?.() ?? null;
    if (!client?.getReleaseAnnouncement) {
      settleReleaseAnnouncement();
      return;
    }
    announcementChecked = true;
    const getAnnouncement = client.getReleaseAnnouncement.bind(client);
    const acknowledge = client.acknowledgeReleaseAnnouncement?.bind(client);
    const readWithTimeout = new Promise<Awaited<ReturnType<typeof getAnnouncement>>>(
      (resolve, reject) => {
        const timeout = ownerWindow.setTimeout(
          () => reject(new Error("Release announcement request timed out")),
          ANNOUNCEMENT_CHECK_TIMEOUT_MS,
        );
        void getAnnouncement({}).then(
          (result) => {
            ownerWindow.clearTimeout(timeout);
            resolve(result);
          },
          (error: unknown) => {
            ownerWindow.clearTimeout(timeout);
            reject(error);
          },
        );
      },
    );
    void Promise.all([readWithTimeout, localeRequest?.catch(() => undefined)])
      .then(([result]) => {
        if (disposed || announcementShown) return;
        if (!result?.unread || !result.announcement) {
          settleReleaseAnnouncement();
          return;
        }
        const { announcement } = result;
        announcementShown = true;
        activeAnnouncementDialog = openReleaseAnnouncementDialog({
          announcement,
          locale,
          ownerDocument: ownerWindow.document,
          onClose() {
            activeAnnouncementDialog = null;
            void acknowledge?.({ version: announcement.version }).catch(() => undefined);
            settleReleaseAnnouncement();
          },
        });
        if (!activeAnnouncementDialog) {
          settleReleaseAnnouncement();
        }
      })
      .catch(() => {
        // Missing RPC, offline state, or invalid payloads remain silent and unacknowledged.
        settleReleaseAnnouncement();
      });
  };

  const clearAnnualPromptRetry = (): void => {
    if (annualPromptRetryTimer !== null) {
      ownerWindow.clearTimeout(annualPromptRetryTimer);
      annualPromptRetryTimer = null;
    }
  };

  const acknowledgeAnnualPrompt = (year: number): void => {
    const requestUsage = options.requestUsageStatistics;
    if (!requestUsage) return;
    void requestUsage(ANNUAL_REPORT_PROMPT_ACKNOWLEDGE_METHOD, { year }, "local").catch(
      () => undefined,
    );
  };

  const openAnnualReport = (year?: number): void => {
    const requestUsage = options.requestUsageStatistics;
    if (disposed || !requestUsage) return;
    if (year !== undefined) acknowledgeAnnualPrompt(year);
    activeAnnualReportDialog?.dispose();
    activeAnnualReportDialog = openStandaloneAnnualReportDialog({
      ...(year !== undefined ? { year } : {}),
      locale,
      ownerDocument: ownerWindow.document,
      request: requestUsage,
      getTargets: () => [{ hostId: "local", label: "Local" }],
      onClose() {
        activeAnnualReportDialog = null;
      },
    });
  };

  const presentAnnualReportPrompt = (year: number): void => {
    if (disposed || annualPromptShown || activeAnnualReportDialog || activeAnnouncementDialog) {
      return;
    }
    annualPromptShown = true;
    activeAnnualPromptDialog = openAnnualReportPromptDialog({
      year,
      locale,
      ownerDocument: ownerWindow.document,
      onOpen() {
        activeAnnualPromptDialog = null;
        acknowledgeAnnualPrompt(year);
        openAnnualReport(year);
      },
      onDismiss() {
        activeAnnualPromptDialog = null;
        acknowledgeAnnualPrompt(year);
      },
    });
  };

  const checkAnnualReportPrompt = (allowPendingRetry = true): void => {
    if (disposed || annualPromptChecked || annualPromptShown) return;
    const requestUsage = options.requestUsageStatistics;
    if (!requestUsage) return;
    annualPromptChecked = true;
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
    void Promise.all([
      requestUsage(
        ANNUAL_REPORT_PROMPT_GET_METHOD,
        timeZone ? { timeZone } : {},
        "local",
        lifecycleController.signal,
      ),
      localeRequest?.catch(() => undefined),
    ])
      .then(([raw]) => {
        if (disposed || annualPromptShown) return;
        const parsed = annualReportPromptGetResultSchema.safeParse(raw);
        if (!parsed.success) return;
        if (parsed.data.shouldPrompt) {
          presentAnnualReportPrompt(parsed.data.year);
          return;
        }
        if (parsed.data.pending && !parsed.data.acknowledged && allowPendingRetry) {
          clearAnnualPromptRetry();
          annualPromptRetryTimer = ownerWindow.setTimeout(() => {
            annualPromptRetryTimer = null;
            annualPromptChecked = false;
            checkAnnualReportPrompt(false);
          }, ANNUAL_PROMPT_RETRY_DELAY_MS);
        }
      })
      .catch(() => {
        // Older Host without annual report prompt RPC stays silent.
      });
  };

  updateFallbackBanner = createUpdateFallbackBanner({
    ownerWindow,
    onOpenUpdates() {
      openSettings("updates");
    },
    onDismiss() {
      updateBannerDismissed = true;
      syncUpdateFallbackBanner();
    },
  });
  mount();
  starSidebarCard = installRendererGitHubStarSidebarCard({
    ownerWindow,
    getClient: () => options.getUpdateClient?.() ?? null,
    messages: rendererSettingsMessages(locale),
  });
  void refreshLocale();
  refreshUpdateIndicator();
  checkReleaseAnnouncement();

  return {
    get locale() {
      return locale;
    },
    get updateState() {
      return currentUpdateState();
    },
    openSettings,
    close() {
      shell?.close();
    },
    refresh() {
      const refreshed = trigger?.refresh() ?? false;
      triggerMounted = refreshed;
      syncUpdateFallbackBanner();
      starSidebarCard?.refresh();
      refreshUpdateIndicator();
      checkReleaseAnnouncement();
      if (announcementSettled) checkAnnualReportPrompt();
      return refreshed;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      settingsOpen = false;
      openGeneration += 1;
      updateCheckGeneration += 1;
      lifecycleController.abort();
      clearCodexReloadTimer();
      clearPluginPagesSync();
      clearUpdateRetry();
      clearUpdatePeriodicRefresh();
      clearAnnualPromptRetry();
      activeAnnouncementDialog?.dispose();
      activeAnnouncementDialog = null;
      activeAnnualPromptDialog?.dispose();
      activeAnnualPromptDialog = null;
      activeAnnualReportDialog?.dispose();
      activeAnnualReportDialog = null;
      updateFallbackBanner?.dispose();
      updateFallbackBanner = null;
      starSidebarCard?.dispose();
      starSidebarCard = null;
      trigger?.dispose();
      shell?.dispose();
      pluginPages?.dispose?.();
      trigger = null;
      shell = null;
      pluginPages = null;
    },
  };
}
