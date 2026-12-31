/**
 * Settings pages for the Web UI: the console's pages, mounted one at a time
 * into a Web settings section and backed by the Web client channel instead of
 * the console server.
 */
import type { ReleaseAnnouncement } from "@codexhost/shared-contracts";
import { createConsoleConnectionDiagnostics } from "./console/connection-diagnostics.js";
import consoleComponentsCss from "./console/components.css";
import receiptCss from "./console/receipt.css";
import annualReportCss from "./console/annual-report/annual-report.css";
import shareDialogCss from "./console/annual-report/share-dialog.css";
import usageCss from "./console/usage/usage.css";
import { startAgentGroupSync } from "./agent-group-sync.js";
import { getAgentGroupPreferenceStore } from "./agent-group-preference.js";
import { installRendererHarnessPreferenceSync } from "./renderer-harness-preferences.js";
import { installIdleReleasePreferenceSync } from "./renderer-idle-release-preference.js";
import { createRendererModelClient, type RendererModelClient } from "./renderer-model-client.js";
import coloredBrandCss from "./renderer-brand-mark.css";
import { mountDeviceQuota } from "./settings/device-quota.js";
import deviceQuotaCss from "./settings/device-quota.css";
import accountsCss from "./settings/accounts.css";
import delegationCss from "./settings/delegation.css";
import sponsorEffectsCss from "./settings/sponsor-effects.css";
import aboutPageCss from "./settings/about-page.css";
import updatesPageCss from "./settings/updates-page.css";
import { createRendererUpdatePageCache } from "./settings/update-cache.js";
import { RendererSettingsPageScope, type RendererSettingsPageDefinition } from "./settings/core.js";
import { mountIdleReleaseControls } from "./settings/idle-release-controls.js";
import { preferenceId } from "./settings/preference-ui.js";
import {
  resolveRendererSettingsLocale,
  rendererSettingsMessages,
  type RendererSettingsMessages,
} from "./settings/localization.js";
import {
  createDefaultRendererSettingsPages,
  resolveLegacyRendererSettingsPageId,
} from "./settings/pages.js";
import {
  openReleaseAnnouncementDialog,
  type ReleaseAnnouncementDialogHandle,
} from "./settings/release-announcement-dialog.js";
import {
  openAnnualReportPromptDialog,
  openStandaloneAnnualReportDialog,
  type AnnualReportOverlayControl,
} from "./console/annual-report/prompt-dialog.js";
import {
  requestConnectionsPageFocus,
  type RendererConnectionDiagnostics,
} from "./settings/connections-page.js";
import type { CliInstallationCache } from "./settings/cli-installation-cache.js";
import settingsCss from "./settings/shell.css";
import tailwindCss from "./settings/tailwind.css";
import { webRequestManager } from "./web-request-manager.js";
import {
  createWebAnnualReportShareTransport,
  createWebUsageStatisticsSource,
  webServerCall,
} from "./web-usage-statistics-source.js";

/** The Web settings modal supplies padding and width; compact layout follows the page width. */
const WEB_LAYOUT_CSS = `.settings-page { background: transparent; overflow: visible; container: codexhost-settings-page / inline-size; }
.settings-page__content { width: 100%; padding: 0; }`;

interface WebSettingsMountOptions {
  locale: string;
  colorScheme: "light" | "dark";
  subscribeInspectionChanged?: (
    listener: (harnessId?: string, directoryChanged?: boolean) => void,
  ) => () => void;
  installationCache?: CliInstallationCache;
  navigateToPage?: (pageId: string) => boolean;
}

let sharedConnectionDiagnostics: RendererConnectionDiagnostics | null = null;
let sharedInstallationCache: CliInstallationCache | undefined;
const sharedUpdatePageCache = createRendererUpdatePageCache({ persist: true });

function getWebConnectionDiagnostics(
  client: RendererModelClient,
  subscribeInspectionChanged: WebSettingsMountOptions["subscribeInspectionChanged"],
): RendererConnectionDiagnostics {
  sharedConnectionDiagnostics ??= createConsoleConnectionDiagnostics(
    client,
    subscribeInspectionChanged,
    () => sharedInstallationCache,
  );
  return sharedConnectionDiagnostics;
}

/** The GUI's idle release group (switch, timeout, loaded sessions) as its own Web section. */
function resourcesPage(
  messages: RendererSettingsMessages,
  client: RendererModelClient,
): RendererSettingsPageDefinition {
  return {
    id: "resources",
    label: messages.resourcesTitle,
    icon: "sliders",
    mount(context) {
      const document = context.content.ownerDocument;
      const header = document.createElement("header");
      header.className = "settings-resources-header";
      const headerCopy = document.createElement("div");
      const heading = document.createElement("h1");
      heading.id = preferenceId("resources-heading");
      heading.className = "settings-section-label";
      heading.textContent = messages.resourcesTitle;
      const description = document.createElement("p");
      description.className = "settings-page-description";
      description.textContent = messages.resourcesDescription;
      headerCopy.append(heading, description);
      header.append(headerCopy);
      context.content.append(header);

      const idleRelease = installIdleReleasePreferenceSync(window);
      const disposeControls = mountIdleReleaseControls(context, messages, () => client, {
        headingTarget: { header, headingId: heading.id },
      });
      const preferences = installRendererHarnessPreferenceSync(window);
      preferences.connect("local", client);
      idleRelease.connect(client);
      return () => {
        disposeControls();
        preferences.dispose();
        idleRelease.dispose();
      };
    },
  };
}

let cachedSettingsSheet: CSSStyleSheet | undefined;
function getWebSettingsStyleSheet(): CSSStyleSheet {
  if (!cachedSettingsSheet) {
    cachedSettingsSheet = new CSSStyleSheet();
    cachedSettingsSheet.replaceSync(
      `${tailwindCss}\n${settingsCss}\n${accountsCss}\n${deviceQuotaCss}\n${delegationCss}\n${sponsorEffectsCss}\n${aboutPageCss}\n${updatesPageCss}\n${consoleComponentsCss}\n${usageCss}\n${receiptCss}\n${annualReportCss}\n${shareDialogCss}\n${coloredBrandCss}\n${WEB_LAYOUT_CSS}`,
    );
  }
  return cachedSettingsSheet;
}

function mount(pageId: string, host: HTMLElement, options: WebSettingsMountOptions): () => void {
  if (options.installationCache) {
    sharedInstallationCache = options.installationCache;
  }
  if (pageId === "connections") {
    const win = window as unknown as { __codexhostPendingConnectionsFocus?: string };
    if (typeof win.__codexhostPendingConnectionsFocus === "string") {
      requestConnectionsPageFocus(win.__codexhostPendingConnectionsFocus);
      delete win.__codexhostPendingConnectionsFocus;
    }
  }
  const messages = rendererSettingsMessages(resolveRendererSettingsLocale([options.locale]));
  const manager = webRequestManager();
  const modelClient = createRendererModelClient([manager]);
  if (!modelClient) throw new Error("Web Host client is unavailable");
  const stopGroupSync = startAgentGroupSync(
    getAgentGroupPreferenceStore("local"),
    () => modelClient,
    { migrateLegacy: false },
  );
  const updateClient = {
    ...(modelClient.getGitHubStarStatus && {
      getGitHubStarStatus: modelClient.getGitHubStarStatus,
    }),
    ...(modelClient.starGitHubRepository && {
      starGitHubRepository: modelClient.starGitHubRepository,
    }),
    checkUpdate: (params?: { force?: boolean }) => modelClient.checkUpdate(params),
    listReleaseHistory: (params?: { force?: boolean; limit?: number }) =>
      modelClient.listReleaseHistory?.(params) ??
      Promise.resolve({ releases: [], fetchedAt: null, degraded: true }),
    startUpdate: (params?: Parameters<RendererModelClient["startUpdate"]>[0]) =>
      modelClient.startUpdate({ ...params, restartTarget: "web" }),
    readUpdateStatus: () => modelClient.readUpdateStatus(),
    ...(modelClient.restartWhenIdle && {
      restartWhenIdle: (
        params?: Parameters<NonNullable<RendererModelClient["restartWhenIdle"]>>[0],
      ) => modelClient.restartWhenIdle!({ ...params, restartTarget: "web" }),
    }),
    ...(modelClient.cancelRestartWhenIdle && {
      cancelRestartWhenIdle: () => modelClient.cancelRestartWhenIdle!(),
    }),
    ...(modelClient.readUpdateRecovery && {
      readUpdateRecovery: () => modelClient.readUpdateRecovery!(),
    }),
    ...(modelClient.dismissUpdateRecovery && {
      dismissUpdateRecovery: () => modelClient.dismissUpdateRecovery!(),
    }),
    ...(modelClient.readUpdatePreferences && {
      readUpdatePreferences: modelClient.readUpdatePreferences,
    }),
    ...(modelClient.setUpdatePreferences && {
      setUpdatePreferences: modelClient.setUpdatePreferences,
    }),
    getReleaseAnnouncement: (params?: { manual?: boolean }) =>
      modelClient.getReleaseAnnouncement?.(params) ?? Promise.resolve(null),
  };
  const usageStatistics = createWebUsageStatisticsSource({
    local: (method, params, _hostId, signal) => manager.sendRequest(method, params, signal),
    call: webServerCall,
  });
  const resolvedPageId = resolveLegacyRendererSettingsPageId(pageId);
  const page = [
    ...createDefaultRendererSettingsPages(
      messages,
      () => updateClient,
      () => getWebConnectionDiagnostics(modelClient, options.subscribeInspectionChanged),
      () => modelClient,
      () => null,
      null,
      () => null,
      () => null,
      usageStatistics.request,
      usageStatistics.hosts,
      undefined,
      () => modelClient,
      undefined,
      () => modelClient,
      undefined,
      { mountDeviceQuota: mountDeviceQuota(messages, webServerCall) },
      sharedUpdatePageCache,
      createWebAnnualReportShareTransport(webServerCall),
    ),
    resourcesPage(messages, modelClient),
  ].find((candidate) => candidate.id === resolvedPageId);
  if (!page) throw new Error(`Settings page ${pageId} is unavailable`);

  host.style.colorScheme = options.colorScheme;
  const shadow = host.shadowRoot ?? host.attachShadow({ mode: "open" });
  shadow.adoptedStyleSheets = [getWebSettingsStyleSheet()];
  const content = document.createElement("div");
  content.className = "settings-page__content";
  content.dataset.page = resolvedPageId;
  const root = document.createElement("div");
  root.className = "settings-page";
  root.append(content);
  shadow.replaceChildren(root);

  const scope = new RendererSettingsPageScope();
  let cleanup: (() => void) | undefined;
  try {
    cleanup = page.mount({
      content,
      signal: scope.signal,
      runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
      ...(options.navigateToPage ? { navigateToPage: options.navigateToPage } : {}),
    });
    if (pageId === "sponsor" && resolvedPageId === "about") {
      content
        .querySelector<HTMLElement>("[data-about-sponsor-section]")
        ?.scrollIntoView?.({ behavior: "smooth", block: "start" });
    }
  } catch {
    content.textContent = messages.pageUnavailable;
  }
  return () => {
    scope.dispose();
    try {
      cleanup?.();
    } catch {
      // A page cannot block closing settings.
    }
    stopGroupSync();
    shadow.replaceChildren();
  };
}

interface WebReleaseAnnouncementOptions {
  locale: string;
  colorScheme: "light" | "dark";
  onClose?: () => void;
}

interface WebReleaseAnnouncementControl {
  setColorScheme(colorScheme: "light" | "dark"): void;
  dispose(): void;
}

function openReleaseAnnouncement(
  announcement: ReleaseAnnouncement,
  options: WebReleaseAnnouncementOptions,
): WebReleaseAnnouncementControl | null {
  const handle: ReleaseAnnouncementDialogHandle | null = openReleaseAnnouncementDialog({
    announcement,
    locale: resolveRendererSettingsLocale([options.locale]),
    ownerDocument: document,
    colorScheme: options.colorScheme,
    ...(options.onClose ? { onClose: options.onClose } : {}),
  });
  if (!handle) return null;
  return {
    setColorScheme(colorScheme) {
      handle.setColorScheme(colorScheme);
    },
    dispose() {
      handle.dispose();
    },
  };
}

interface WebAnnualReportPromptOptions {
  year: number;
  locale: string;
  colorScheme: "light" | "dark";
  revisitHint?: string;
  onOpen?: () => void;
  onDismiss?: () => void;
}

interface WebAnnualReportOpenOptions {
  year?: number;
  locale: string;
  colorScheme: "light" | "dark";
  onClose?: () => void;
}

function openAnnualReportPrompt(
  options: WebAnnualReportPromptOptions,
): WebReleaseAnnouncementControl | null {
  const handle: AnnualReportOverlayControl | null = openAnnualReportPromptDialog({
    year: options.year,
    locale: options.locale,
    ownerDocument: document,
    colorScheme: options.colorScheme,
    ...(options.revisitHint ? { revisitHint: options.revisitHint } : {}),
    ...(options.onOpen ? { onOpen: options.onOpen } : {}),
    ...(options.onDismiss ? { onDismiss: options.onDismiss } : {}),
  });
  if (!handle) return null;
  return {
    setColorScheme(colorScheme) {
      handle.setColorScheme(colorScheme);
    },
    dispose() {
      handle.dispose();
    },
  };
}

function openAnnualReport(
  options: WebAnnualReportOpenOptions,
): WebReleaseAnnouncementControl | null {
  const manager = webRequestManager();
  const modelClient = createRendererModelClient([manager]);
  const usageStatistics = createWebUsageStatisticsSource({
    local: (method, params, _hostId, signal) =>
      manager.sendRequest(method, params, signal ? { signal } : undefined),
    call: webServerCall,
  });

  let disposed = false;
  const harnessNames = new Map<string, string>();
  const resolvedLocale = resolveRendererSettingsLocale([options.locale]);
  const localLabel = resolvedLocale === "zh-CN" ? "本机" : "This Machine";

  // Populate Harness display names asynchronously without delaying initial journal render.
  if (modelClient?.listHarnessPlugins) {
    void modelClient
      .listHarnessPlugins()
      .then((value) => {
        if (disposed || !value) return;
        for (const plugin of value.plugins) {
          harnessNames.set(plugin.id, plugin.name);
        }
      })
      .catch(() => {
        // Fall back to Harness IDs when plugin metadata is unavailable.
      });
  }

  // Open immediately with local-first scanning, then discover SSH / Official Relay / LAN peers
  // in the background so slow or offline remote nodes never block viewing local data.
  let inner: AnnualReportOverlayControl | null = openStandaloneAnnualReportDialog({
    ...(options.year !== undefined ? { year: options.year } : {}),
    locale: options.locale,
    ownerDocument: document,
    colorScheme: options.colorScheme,
    request: usageStatistics.request,
    getTargets: () => [{ hostId: "local", label: localLabel }],
    discoverTargets: async (signal) => {
      const remoteHosts = await usageStatistics.hosts(signal);
      return remoteHosts.map((host) => ({
        hostId: host.hostId,
        label: host.label ?? host.hostId,
      }));
    },
    shareTransport: createWebAnnualReportShareTransport(webServerCall),
    harnessName: (id) => harnessNames.get(id) ?? id,
    ...(options.onClose ? { onClose: options.onClose } : {}),
  });

  return {
    setColorScheme(next) {
      inner?.setColorScheme(next);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      inner?.dispose();
      inner = null;
    },
  };
}

(
  window as unknown as {
    __codexhostWebSettingsV1?: {
      mount: typeof mount;
      openReleaseAnnouncement: typeof openReleaseAnnouncement;
      openAnnualReportPrompt: typeof openAnnualReportPrompt;
      openAnnualReport: typeof openAnnualReport;
      focusConnectionsAgent: typeof requestConnectionsPageFocus;
    };
  }
).__codexhostWebSettingsV1 = {
  mount,
  openReleaseAnnouncement,
  openAnnualReportPrompt,
  openAnnualReport,
  focusConnectionsAgent: requestConnectionsPageFocus,
};
