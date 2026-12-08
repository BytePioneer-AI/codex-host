/**
 * Settings pages for the Web UI: the console's pages, mounted one at a time
 * into a Web settings section and backed by the Web client channel instead of
 * the console server.
 */
import type { ReleaseAnnouncement } from "@codexhost/shared-contracts";
import { createConsoleConnectionDiagnostics } from "./console/connection-diagnostics.js";
import consoleComponentsCss from "./console/components.css";
import usageCss from "./console/usage/usage.css";
import { startAgentGroupSync } from "./agent-group-sync.js";
import { getSharedAgentGroupPreferenceStore } from "./agent-group-preference.js";
import { installRendererHarnessPreferenceSync } from "./renderer-harness-preferences.js";
import { installIdleReleasePreferenceSync } from "./renderer-idle-release-preference.js";
import { createRendererModelClient, type RendererModelClient } from "./renderer-model-client.js";
import coloredBrandCss from "./renderer-brand-mark.css";
import accountsCss from "./settings/accounts.css";
import delegationCss from "./settings/delegation.css";
import { RendererSettingsPageScope, type RendererSettingsPageDefinition } from "./settings/core.js";
import { mountIdleReleaseControls } from "./settings/idle-release-controls.js";
import { preferenceId } from "./settings/preference-ui.js";
import {
  resolveRendererSettingsLocale,
  rendererSettingsMessages,
  type RendererSettingsMessages,
} from "./settings/localization.js";
import { createDefaultRendererSettingsPages } from "./settings/pages.js";
import {
  openReleaseAnnouncementDialog,
  type ReleaseAnnouncementDialogHandle,
} from "./settings/release-announcement-dialog.js";
import {
  openExtensionAutoStarPrompt,
  shouldPromptExtensionAutoStar,
  type ExtensionAutoStarPromptHandle,
} from "./settings/extension-auto-star.js";
import {
  requestConnectionsPageFocus,
  type RendererConnectionDiagnostics,
} from "./settings/connections-page.js";
import type { CliInstallationCache } from "./settings/cli-installation-cache.js";
import settingsCss from "./settings/shell.css";
import tailwindCss from "./settings/tailwind.css";
import { webRequestManager } from "./web-request-manager.js";

/** The Web settings modal supplies padding and width; compact layout follows the page width. */
const WEB_LAYOUT_CSS = `.settings-page { background: transparent; overflow: visible; container: codexhost-settings-page / inline-size; }
.settings-page__content { width: 100%; padding: 0; }`;

interface WebSettingsMountOptions {
  locale: string;
  colorScheme: "light" | "dark";
  subscribeInspectionChanged?: (listener: (harnessId?: string) => void) => () => void;
  installationCache?: CliInstallationCache;
}

let sharedConnectionDiagnostics: RendererConnectionDiagnostics | null = null;
let sharedInstallationCache: CliInstallationCache | undefined;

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
      `${tailwindCss}\n${settingsCss}\n${accountsCss}\n${delegationCss}\n${consoleComponentsCss}\n${usageCss}\n${coloredBrandCss}\n${WEB_LAYOUT_CSS}`,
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
    getSharedAgentGroupPreferenceStore(),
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
    ...(modelClient.getExtensionAutoStar && {
      getExtensionAutoStar: modelClient.getExtensionAutoStar,
    }),
    ...(modelClient.setExtensionAutoStar && {
      setExtensionAutoStar: modelClient.setExtensionAutoStar,
    }),
    checkUpdate: () => modelClient.checkUpdate(),
    startUpdate: () => modelClient.startUpdate(),
    readUpdateStatus: () => modelClient.readUpdateStatus(),
    getMacOsSigningStatus: () => modelClient.getMacOsSigningStatus?.() ?? Promise.resolve(null),
    setupMacOsSigning: () => {
      if (!modelClient.setupMacOsSigning) {
        return Promise.reject(new Error("macOS local signing is unavailable"));
      }
      return modelClient.setupMacOsSigning();
    },
    removeMacOsSigning: () => {
      if (!modelClient.removeMacOsSigning) {
        return Promise.reject(new Error("macOS local signing is unavailable"));
      }
      return modelClient.removeMacOsSigning();
    },
    getReleaseAnnouncement: (params?: { manual?: boolean }) =>
      modelClient.getReleaseAnnouncement?.(params) ?? Promise.resolve(null),
  };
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
      (method, params) => manager.sendRequest(method, params),
      undefined,
      undefined,
      () => modelClient,
      undefined,
      () => modelClient,
    ),
    resourcesPage(messages, modelClient),
  ].find((candidate) => candidate.id === pageId);
  if (!page) throw new Error(`Settings page ${pageId} is unavailable`);

  host.style.colorScheme = options.colorScheme;
  const shadow = host.shadowRoot ?? host.attachShadow({ mode: "open" });
  shadow.adoptedStyleSheets = [getWebSettingsStyleSheet()];
  const content = document.createElement("div");
  content.className = "settings-page__content";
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
    });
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

/**
 * Asks the one-time automatic plugin Star question when the Host has none recorded yet and
 * the local `gh` login can star. Resolves to the open prompt, or null when nothing is asked.
 */
async function promptExtensionAutoStar(
  options: WebReleaseAnnouncementOptions,
): Promise<WebReleaseAnnouncementControl | null> {
  const modelClient = createRendererModelClient([webRequestManager()]);
  const save = modelClient?.setExtensionAutoStar;
  const state = await modelClient?.getExtensionAutoStar?.();
  if (!save || !state || !shouldPromptExtensionAutoStar(state)) return null;
  const handle: ExtensionAutoStarPromptHandle | null = openExtensionAutoStarPrompt({
    state,
    locale: resolveRendererSettingsLocale([options.locale]),
    ownerDocument: document,
    colorScheme: options.colorScheme,
    onAnswer(enabled) {
      return save(enabled).then(() => options.onClose?.());
    },
  });
  return handle;
}

(
  window as unknown as {
    __codexhostWebSettingsV1?: {
      mount: typeof mount;
      openReleaseAnnouncement: typeof openReleaseAnnouncement;
      promptExtensionAutoStar: typeof promptExtensionAutoStar;
      focusConnectionsAgent: typeof requestConnectionsPageFocus;
    };
  }
).__codexhostWebSettingsV1 = {
  mount,
  openReleaseAnnouncement,
  promptExtensionAutoStar,
  focusConnectionsAgent: requestConnectionsPageFocus,
};
