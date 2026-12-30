/** Register the HTTP(S) Browser tab type in the right Sidebar. */
import type { ShortcutCommandId } from "@deepseek-ai/dsh-client-shortcuts/client";
import type { Context } from "@deepseek-ai/cordis";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import {
  shouldAutoFocusTextInput,
  triggerMobileHapticImpact,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  MAX_BROWSER_ANNOTATIONS,
  type BrowserElementAnnotation,
} from "@codexhost/shared-contracts/browser-annotation";
import type { TabId } from "@deepseek-ai/dsh-client-ui-dockkit";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type {} from "@deepseek-ai/dsh-api-remotes/client";
import type {} from "@deepseek-ai/dsh-client-locale/client";
import type {} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import type {} from "@deepseek-ai/dsh-client-ui-session/client";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar-right/client";
import type {} from "@deepseek-ai/dsh-api-workspace-controller/client";
import {
  SIDEBAR_BROWSER_COLLAB_CHANGED_EVENT,
  type SidebarBrowserCollabTabSummary,
} from "@codexhost/shared-contracts/sidebar-browser";
import {
  CHROME_EXTENSION_CHANGED_EVENT,
  CHROME_EXTENSION_PING_METHOD,
  CHROME_EXTENSION_REVEAL_METHOD,
  CHROME_EXTENSION_SET_IDLE_DETACH_METHOD,
  CHROME_EXTENSION_SETUP_METHOD,
  CHROME_EXTENSION_STATUS_METHOD,
  isChromeExtensionTabKey,
  type ChromeExtensionIdleDetachMode,
  type ChromeExtensionSetupResult,
  type ChromeExtensionStatusSnapshot,
} from "@codexhost/shared-contracts/chrome-extension-browser";
import {
  BROWSER_SETTINGS_NAMESPACE,
  DEFAULT_BROWSER_ADDRESS_OPENING,
  DEFAULT_BROWSER_SEARCH_ENGINE,
  DEFAULT_BROWSER_VIEWPORT,
  type BrowserAddressOpening,
  type BrowserSearchEngine,
  type BrowserSettings,
} from "../browser-settings.ts";
import {
  deleteCustomViewportSettings,
  normalizeCustomViewports,
  upsertCustomViewportTemplate,
} from "../browser-viewport.ts";
import {
  BrowserBody,
  type BrowserBodyProps,
  type BrowserChromeExtensionBridge,
} from "./view/BrowserBody.tsx";
import type {
  BrowserViewportBridge,
  BrowserViewportSettingsSnapshot,
} from "./view/BrowserViewportBridge.ts";
import { BrowserTitle } from "./view/BrowserTitle.tsx";
import { SidebarBrowserControlDock } from "./view/SidebarBrowserControlDock.tsx";
import { createBrowserControllers } from "./browser/BrowserController.ts";
import type { BrowserInjected, BrowserPreferences } from "./browser/BrowserController.ts";
import {
  callSidebarBrowserRpc,
  decodeSessionIdentity,
  isCollabTabKey,
  isPopupTabKey,
  matchesSessionId,
  parseSidebarBrowserCollabTabsPayload,
  SidebarBrowserCollabStore,
} from "./collab/collab-store.ts";
import {
  findExistingCollabTabForKey,
  planCollabTabReconciliation,
  readPersistedBrowserTabStates,
  type InspectedBrowserTab,
} from "./collab/collab-reconcile.ts";
import { observeCollabBrowserFocus } from "./collab/collab-focus.ts";
import { BrowserChoiceRow, type BrowserChoiceRowInjected } from "./settings/BrowserChoiceRow.tsx";
import { ChromeExtensionRow } from "./settings/ChromeExtensionRow.tsx";
import { DirectSession } from "./remote/DirectSession.ts";
import { createRemotePage } from "./remote/pages.ts";
import { createElectronPage } from "./electron/pages.ts";
import { getTauriSidebarBrowserBridge } from "./tauri/bridge.ts";
import { createTauriPage } from "./tauri/pages.ts";
import type { DesktopBrowserBridge } from "../types.ts";
import { browserWorkspace } from "./electron/workspace.ts";
import type { BrowserPageFactory, BrowserPageOptions } from "./browser/BrowserPage.ts";
import { BROWSER_ID, BROWSER_KIND, browserDefinition } from "./definition.tsx";
import { loaders as localeLoaders } from "./locales.ts";
import { createBrowserStore } from "./browser/store.ts";

export type { BrowserBodyProps } from "./view/BrowserBody.tsx";
export type {
  BrowserControllerState,
  BrowserInjected,
  BrowserMountRequest,
} from "./browser/BrowserController.ts";
export type {
  BrowserCarrierKind,
  BrowserFrame,
  BrowserFrameState,
  BrowserHostUnavailableState,
  BrowserLoadError,
  BrowserPortForwardInfo,
  BrowserRemoteHostInfo,
  BrowserSandboxControl,
  BrowserStreamMetrics,
} from "./browser/BrowserFrame.ts";
export {
  dispatchRemoteDownload,
  dispatchSidebarBrowserDownloadEvent,
  getMobileDownloadsBridge,
  getRegisteredSidebarBrowserDownloadEventHandler,
  registerSidebarBrowserDownloadEventHandler,
  registerSidebarBrowserDownloadHandler,
  sidebarBrowserDownloadUrl,
  streamToMobileDownloadsBridge,
} from "./remote/downloads.ts";
export type {
  DispatchRemoteDownloadOptions,
  DispatchSidebarBrowserDownloadEventOptions,
  MobileDownloadsBridgeV1,
  RemoteDownloadDescriptor,
  RemoteDownloadDispatchKind,
  RemoteDownloadHandler,
} from "./remote/downloads.ts";
export {
  buildCollabTabKey,
  decodeSessionIdentity,
  fetchSidebarBrowserCollabList,
  isCollabTabKey,
  matchesSessionId,
  parseSidebarBrowserCollabTabsPayload,
  parseSidebarBrowserCollabTabSummary,
  sendSidebarBrowserControl,
  SidebarBrowserCollabStore,
} from "./collab/collab-store.ts";
export type {
  DecodedSessionIdentity,
  SidebarBrowserCollabSnapshot,
  SidebarBrowserCollabStoreOptions,
  SidebarBrowserLocalFrameControl,
} from "./collab/collab-store.ts";
export type {
  BrowserOpenTabRequest,
  BrowserPage,
  BrowserPageFactory,
  BrowserPageOptions,
} from "./browser/BrowserPage.ts";
export type { BrowserPresentation } from "./view/BrowserPresentation.ts";
export type {
  BrowserFailure,
  BrowserHistoryEntry,
  BrowserNavigationStatus,
  BrowserTabState,
} from "./browser/BrowserPersistence.ts";
export type { SidebarBrowserKey } from "./locales.ts";
export type { BrowserState } from "./browser/store.ts";
export type { BrowserAddressFailure, BrowserAddressResult, BrowserTarget } from "./browser/url.ts";

declare module "@deepseek-ai/dsh-client-ui-sidebar-right/client" {
  interface SidebarRightTabParamsMap {
    /** Optional initial Browser URL and collaborative stream tab routing params. */
    browser: {
      readonly url?: string;
      readonly tabKey?: string;
      readonly collabTab?: boolean;
      readonly attachOnly?: boolean;
      readonly createdByAgent?: boolean;
    };
  }
}

function isCollabPageOptions(options: BrowserPageOptions): boolean {
  if (options.collabTab !== undefined) return options.collabTab;
  return (
    options.initial?.collabTab === true ||
    isCollabTabKey(options.remoteTabKey) ||
    isCollabTabKey(options.initial?.remoteTabKey) ||
    isCollabTabKey(options.tabId)
  );
}

function isAttachOnlyPageOptions(options: BrowserPageOptions): boolean {
  if (options.attachOnly !== undefined) return options.attachOnly;
  return (
    options.initial?.attachOnly === true ||
    isPopupTabKey(options.remoteTabKey) ||
    isPopupTabKey(options.initial?.remoteTabKey)
  );
}

function usesRemoteStreamPage(options: BrowserPageOptions): boolean {
  return isCollabPageOptions(options) || isAttachOnlyPageOptions(options);
}

function resolveRemoteTabKey(
  sessionId: BrowserBodyProps["sessionId"],
  options: BrowserPageOptions,
): string {
  return (
    options.remoteTabKey ?? options.initial?.remoteTabKey ?? `${String(sessionId)}:${options.tabId}`
  );
}

/** Required Browser services. */
export const inject = ["slots", "locale", "sidebarRight", "sidebarRightTabs", "configForms"];

/** Register the Browser type, localized guide entry, body, and title. */
export function apply(ctx: Context): void {
  const namespace = "sidebarBrowser";
  const t = ctx.locale.bind(namespace);
  ctx.inject(["shortcuts"], (ctx) => {
    ctx.effect(
      () =>
        ctx.shortcuts.register({
          id: "browser.new" as ShortcutCommandId,
          label: () => t("guide.title"),
          aliases: ["browser", "new browser tab"],
          defaults: {
            "desktop:macos": { code: "KeyT", modifiers: ["primary"] },
            "desktop:windows": { code: "KeyT", modifiers: ["primary"] },
            "desktop:linux": { code: "KeyT", modifiers: ["primary"] },
            "web:macos": { code: "KeyT", modifiers: ["primary", "alt"] },
            "web:windows": { code: "KeyT", modifiers: ["primary", "alt"] },
          },
          // Each tab plugin owns its command's availability, localized refusal, and tab kind.
          /* jscpd:ignore-start */
          regions: ["page", "editable", "terminal"],
          modals: [],
          resolve: ({ target: element }) => {
            const target = ctx.sidebarRight.commandTarget(element);
            if (target === undefined) return { status: "blocked", reason: t("shortcut.noSession") };
            return {
              status: "handled",
              run: () => {
                ctx.sidebarRight.openTabFromTarget("browser", target);
              },
            };
          },
          /* jscpd:ignore-end */
        }),
      "ui-sidebar-browser: shortcut",
    );
  });
  const baseStore = createBrowserStore();
  const sessionBrowserStores = new Map<
    string,
    { getSnapshot: () => ReturnType<ReturnType<typeof baseStore.create>["getSnapshot"]> }
  >();
  const store: typeof baseStore = {
    ...baseStore,
    create: (scopeKey) => {
      const instance = baseStore.create(scopeKey);
      if (scopeKey !== undefined) {
        sessionBrowserStores.set(scopeKey, instance);
      }
      return {
        ...instance,
        clearPersisted() {
          instance.clearPersisted();
          if (scopeKey !== undefined && sessionBrowserStores.get(scopeKey) === instance) {
            sessionBrowserStores.delete(scopeKey);
          }
        },
      };
    },
  };
  const collabStore = new SidebarBrowserCollabStore();
  ctx.effect(() => () => collabStore.dispose(), "ui-sidebar-browser.collab-store");
  const openTabs = ctx.sidebarRight.openTabs;
  const settings = ctx.configForms.get<BrowserSettings>(BROWSER_SETTINGS_NAMESPACE);
  const searchEngine = createSnapshotStore<BrowserSearchEngine>(
    settings.getSnapshot().value?.searchEngine ?? DEFAULT_BROWSER_SEARCH_ENGINE,
  );
  const addressOpening = createSnapshotStore<BrowserAddressOpening>(
    settings.getSnapshot().value?.addressOpening ?? DEFAULT_BROWSER_ADDRESS_OPENING,
  );
  const initialSettings = settings.getSnapshot().value;
  const viewportSettings = createSnapshotStore<BrowserViewportSettingsSnapshot>({
    defaultViewport: initialSettings?.defaultViewport ?? DEFAULT_BROWSER_VIEWPORT,
    customViewports: normalizeCustomViewports(initialSettings?.customViewports),
  });
  ctx.effect(
    () =>
      settings.subscribe(() => {
        const accepted = settings.getSnapshot().value;
        if (accepted?.searchEngine !== undefined) searchEngine.set(accepted.searchEngine);
        if (accepted?.addressOpening !== undefined) addressOpening.set(accepted.addressOpening);
        if (accepted !== undefined) {
          viewportSettings.set({
            defaultViewport: accepted.defaultViewport ?? DEFAULT_BROWSER_VIEWPORT,
            customViewports: normalizeCustomViewports(accepted.customViewports),
          });
        }
      }),
    "ui-sidebar-browser.settings",
  );
  const acceptedViewportSettings = (
    fallback: BrowserViewportSettingsSnapshot,
  ): BrowserViewportSettingsSnapshot => {
    const accepted = settings.getSnapshot().value;
    if (accepted === undefined) return fallback;
    return {
      defaultViewport: accepted.defaultViewport ?? DEFAULT_BROWSER_VIEWPORT,
      customViewports: normalizeCustomViewports(accepted.customViewports),
    };
  };
  const viewportBridge: BrowserViewportBridge = {
    settings: viewportSettings,
    setDefaultViewport: async (value) => {
      const previous = viewportSettings.getSnapshot();
      if (previous.defaultViewport !== value) {
        viewportSettings.set({ ...previous, defaultViewport: value });
      }
      const accepted = await settings.set("defaultViewport", value).catch(() => false);
      if (!accepted) viewportSettings.set(acceptedViewportSettings(previous));
      return accepted;
    },
    saveCustomViewport: async (template) => {
      const previous = viewportSettings.getSnapshot();
      const customViewports = upsertCustomViewportTemplate(previous.customViewports, template);
      viewportSettings.set({ ...previous, customViewports });
      const accepted = await settings.set("customViewports", customViewports).catch(() => false);
      if (!accepted) viewportSettings.set(acceptedViewportSettings(previous));
      return accepted;
    },
    deleteCustomViewport: async (id) => {
      const previous = viewportSettings.getSnapshot();
      const next = deleteCustomViewportSettings(previous, id);
      viewportSettings.set({
        defaultViewport: next.defaultViewport,
        customViewports: next.customViewports,
      });
      const accepted = await settings
        .mutate([
          { op: "set", path: ["customViewports"], value: next.customViewports },
          ...(next.resetDefault
            ? [{ op: "set" as const, path: ["defaultViewport"], value: next.defaultViewport }]
            : []),
        ])
        .catch(() => false);
      if (!accepted) viewportSettings.set(acceptedViewportSettings(previous));
      return accepted;
    },
  };
  const preferences: BrowserPreferences = {
    searchEngine: () => searchEngine.getSnapshot(),
    addressOpening: () => addressOpening.getSnapshot(),
    openExternal: (url) => {
      window.open(url, "_blank", "noopener,noreferrer");
    },
  };
  const preferenceRow = (
    id: string,
    order: number,
    injected: () => BrowserChoiceRowInjected,
  ): void => {
    ctx.effect(
      () =>
        ctx.slots.inject("settings.general.item", () =>
          ctx.slots.register(
            { name: "settings.general.item", id, order, locale: namespace, inject: injected },
            BrowserChoiceRow,
          ),
        ),
      `ui-sidebar-browser.${id}`,
    );
  };
  // Directly below the Chat link destination row (order 17).
  preferenceRow("browser-search-engine", 17.25, () => ({
    hooks: { choice: searchEngine },
    title: "settings.searchEngine.title",
    description: "settings.searchEngine.description",
    choices: [
      { id: "bing", label: "settings.searchEngine.bing" },
      { id: "google", label: "settings.searchEngine.google" },
      { id: "baidu", label: "settings.searchEngine.baidu" },
      { id: "duckduckgo", label: "settings.searchEngine.duckduckgo" },
    ],
    choose: (id) => {
      searchEngine.set(id as BrowserSearchEngine);
      void settings.set("searchEngine", id as BrowserSearchEngine).catch(() => {
        // The local choice remains usable when persistence is unavailable.
      });
    },
  }));
  preferenceRow("browser-address-opening", 17.5, () => ({
    hooks: { choice: addressOpening },
    title: "settings.addressOpening.title",
    description: "settings.addressOpening.description",
    choices: [
      { id: "sidebar", label: "settings.addressOpening.sidebar" },
      { id: "new-tab", label: "settings.addressOpening.newTab" },
    ],
    choose: (id) => {
      addressOpening.set(id as BrowserAddressOpening);
      void settings.set("addressOpening", id as BrowserAddressOpening).catch(() => {
        // The local choice remains usable when persistence is unavailable.
      });
    },
  }));
  const chromeExtensionStatus = createSnapshotStore<ChromeExtensionStatusSnapshot | null>(null);
  const refreshChromeExtensionStatus = async (): Promise<void> => {
    const next = await callSidebarBrowserRpc<ChromeExtensionStatusSnapshot>(
      CHROME_EXTENSION_STATUS_METHOD,
      {},
    ).catch(() => undefined);
    if (next !== undefined) chromeExtensionStatus.set(next);
  };
  const runChromeGuidedSetup = async (): Promise<ChromeExtensionSetupResult | undefined> => {
    const res = await callSidebarBrowserRpc<ChromeExtensionSetupResult>(
      CHROME_EXTENSION_SETUP_METHOD,
      {},
    );
    await refreshChromeExtensionStatus();
    return res;
  };
  const draftUseLocalChromeInSession = (
    sessionId: BrowserBodyProps["sessionId"],
    url?: string,
  ): boolean => {
    const conversation = ctx.get("conversation");
    const sessions = ctx.get("sessions");
    if (conversation === undefined || sessions === undefined) return false;
    const binding = sessions.binding(sessionId);
    if (binding === undefined || binding.session.getSnapshot().removed) return false;
    let sessionInput;
    try {
      sessionInput = conversation.input.for(binding.ctx);
    } catch {
      return false;
    }
    const cleanUrl =
      typeof url === "string" && /^https?:\/\//iu.test(url.trim()) ? url.trim() : undefined;
    const prompt = cleanUrl
      ? t("chromeBridge.draftWithUrl", { url: cleanUrl })
      : t("chromeBridge.draftPrompt");
    const existing = sessionInput.state.getSnapshot().draft;
    if (!existing.includes(prompt)) {
      const nextDraft = existing.trim().length > 0 ? `${existing.trimEnd()}\n${prompt}` : prompt;
      sessionInput.setDraft(nextDraft);
    }
    if (shouldAutoFocusTextInput()) {
      sessionInput.focus();
    }
    return true;
  };
  const chromeExtensionBridge: BrowserChromeExtensionBridge = {
    status: chromeExtensionStatus,
    runGuidedSetup: runChromeGuidedSetup,
    draftUseInSession: draftUseLocalChromeInSession,
  };
  ctx.effect(
    () =>
      ctx.slots.inject("settings.general.item", () =>
        ctx.slots.register(
          {
            name: "settings.general.item",
            id: "browser-chrome-extension",
            order: 17.75,
            locale: namespace,
            inject: () => ({
              hooks: { status: chromeExtensionStatus },
              refresh: refreshChromeExtensionStatus,
              runGuidedSetup: runChromeGuidedSetup,
              revealFolder: async () => {
                await callSidebarBrowserRpc(CHROME_EXTENSION_REVEAL_METHOD, {});
              },
              setIdleDetachMode: async (mode: ChromeExtensionIdleDetachMode) => {
                const next = await callSidebarBrowserRpc<ChromeExtensionStatusSnapshot>(
                  CHROME_EXTENSION_SET_IDLE_DETACH_METHOD,
                  { mode },
                );
                if (next !== undefined) chromeExtensionStatus.set(next);
              },
              ping: async (instanceId?: string) => {
                const res = await callSidebarBrowserRpc<{
                  ok: boolean;
                  latencyMs?: number;
                  error?: string;
                }>(CHROME_EXTENSION_PING_METHOD, instanceId ? { instanceId } : {});
                return res ?? { ok: false, error: "Request failed." };
              },
            }),
          },
          ChromeExtensionRow,
        ),
      ),
    "ui-sidebar-browser.browser-chrome-extension",
  );
  const carrier = (
    globalThis as typeof globalThis & {
      dshDesktop?: { readonly protocolVersion: number; readonly browser?: DesktopBrowserBridge };
    }
  ).dshDesktop;
  const desktop = carrier?.protocolVersion === 1 ? carrier.browser : undefined;
  const tauriBridge = desktop === undefined ? getTauriSidebarBrowserBridge() : undefined;
  ctx.effect(() => ctx.locale.registerLazy(namespace, localeLoaders), "ui-sidebar-browser.copy");
  ctx.effect(
    () =>
      ctx.sidebarRightTabs.register({
        ...browserDefinition(t),
        keepMounted: desktop !== undefined || tauriBridge !== undefined,
        pinSessionView: desktop !== undefined,
      }),
    "ui-sidebar-browser.type",
  );
  const direct = new DirectSession();
  ctx.effect(() => () => direct.dispose(), "ui-sidebar-browser.direct");

  const inspectSessionBrowserTabs = (sessionId: SessionId): InspectedBrowserTab[] => {
    const records = ctx.sidebarRight.tabsIn(sessionId).filter((tab) => tab.kind === BROWSER_KIND);
    if (records.length === 0) return [];
    const sessionKey = String(sessionId);
    const liveByTab = sessionBrowserStores.get(sessionKey)?.getSnapshot().byTab;
    const persistedByTab = liveByTab ?? readPersistedBrowserTabStates(sessionKey);
    return records.map((tab) => {
      const binding = collabStore.findBindingForTabId(sessionKey, tab.id);
      let navParams:
        | {
            readonly tabKey?: string;
            readonly collabTab?: boolean;
            readonly createdByAgent?: boolean;
          }
        | undefined;
      try {
        navParams = ctx.sidebarRight.tabDomain
          .occurrence(sessionId, { id: tab.id })
          .navigation.getSnapshot().params as typeof navParams;
      } catch {
        navParams = undefined;
      }
      const saved = persistedByTab?.[tab.id];
      const tabKey = binding?.tabKey ?? navParams?.tabKey ?? saved?.remoteTabKey;
      const collabTab =
        navParams?.collabTab === true || saved?.collabTab === true || isCollabTabKey(tabKey);
      const createdByAgent = navParams?.createdByAgent ?? saved?.createdByAgent;
      return {
        tabId: tab.id,
        ...(tabKey === undefined ? {} : { tabKey }),
        ...(collabTab ? { collabTab: true } : {}),
        ...(createdByAgent === undefined ? {} : { createdByAgent }),
        ...(binding !== undefined ? { hasLiveBinding: true } : {}),
      };
    });
  };

  const focusExistingCollabTab = (targetSessionId: string, tabId: TabId): void => {
    const mounted = ctx.sidebarRight.mounted.getSnapshot();
    if (mounted !== undefined && matchesSessionId(String(mounted), targetSessionId)) {
      if (!ctx.sidebarRight.isExpanded()) ctx.sidebarRight.toggleExpanded();
      ctx.sidebarRight.focus(tabId);
    }
  };

  const openOrFocusCollabTab = (
    targetSessionId: string,
    summary: SidebarBrowserCollabTabSummary,
  ): void => {
    if (isChromeExtensionTabKey(summary.tabKey)) return;
    const sessionId = targetSessionId as SessionId;
    const inspected = inspectSessionBrowserTabs(sessionId);
    const mounted = ctx.sidebarRight.mounted.getSnapshot();
    const activeTabId =
      mounted !== undefined && matchesSessionId(String(mounted), targetSessionId)
        ? ctx.sidebarRight.activeTab.getSnapshot()?.id
        : undefined;

    const existing = collabStore.findBindingForKey(summary.tabKey);
    if (existing !== undefined && matchesSessionId(existing.sessionId, targetSessionId)) {
      const stillOpen =
        inspected.length === 0 || inspected.some((tab) => tab.tabId === existing.tabId);
      if (stillOpen) {
        focusExistingCollabTab(targetSessionId, existing.tabId as TabId);
        return;
      }
      collabStore.unbindTab(existing.sessionId, existing.tabId);
    }

    const existingTab = findExistingCollabTabForKey(inspected, summary.tabKey, activeTabId);
    if (existingTab !== undefined) {
      collabStore.bindTab(existingTab.tabId, targetSessionId, summary.tabKey);
      focusExistingCollabTab(targetSessionId, existingTab.tabId);
      return;
    }

    ctx.sidebarRight.openTabIn(sessionId, BROWSER_KIND, {
      params: {
        tabKey: summary.tabKey,
        collabTab: true,
        attachOnly: true,
        createdByAgent: summary.createdByAgent,
        ...(summary.displayUrl === undefined ? {} : { url: summary.displayUrl }),
      },
      revealIfOpened: false,
    });
  };

  const reconcileSessionCollabTabs = (
    sessionId: SessionId,
    serverTabs: readonly SidebarBrowserCollabTabSummary[],
  ): void => {
    const inspected = inspectSessionBrowserTabs(sessionId);
    const activeTabId =
      ctx.sidebarRight.mounted.getSnapshot() === sessionId
        ? ctx.sidebarRight.activeTab.getSnapshot()?.id
        : undefined;
    const closedSet = new Set<TabId>();
    if (inspected.length > 0) {
      const { closeTabIds } = planCollabTabReconciliation(inspected, serverTabs, activeTabId);
      for (const tabId of closeTabIds) {
        closedSet.add(tabId);
        collabStore.unbindTab(String(sessionId), tabId);
        ctx.sidebarRight.closeIn(sessionId, tabId);
      }
    }

    const openTabKeys = new Set<string>();
    for (const tab of inspected) {
      if (closedSet.has(tab.tabId)) continue;
      if (tab.tabKey !== undefined) openTabKeys.add(tab.tabKey);
    }

    const sessionKey = String(sessionId);
    const pendingAgentTabs = collabStore.getPendingAgentTabsForSession(sessionKey, openTabKeys);
    for (const summary of pendingAgentTabs) {
      collabStore.markAutoOpened(summary);
      openOrFocusCollabTab(sessionKey, summary);
    }
  };

  ctx.effect(
    () =>
      collabStore.onServerSync((serverTabs) => {
        const readySession = ctx.sidebarRight.ready.getSnapshot();
        if (readySession !== undefined) {
          reconcileSessionCollabTabs(readySession, serverTabs);
        }
      }),
    "ui-sidebar-browser.collab-reconcile-server",
  );

  ctx.effect(() => {
    const syncReadySession = (): void => {
      const readySession = ctx.sidebarRight.ready.getSnapshot();
      if (readySession !== undefined && collabStore.hasServerSnapshot()) {
        reconcileSessionCollabTabs(readySession, collabStore.getServerTabs());
      }
    };
    syncReadySession();
    return ctx.sidebarRight.ready.subscribe(syncReadySession);
  }, "ui-sidebar-browser.collab-reconcile-ready");

  ctx.effect(
    () =>
      collabStore.onAutoOpen((summary) => {
        const mountedSession = ctx.sidebarRight.mounted.getSnapshot();
        if (mountedSession === undefined) return false;
        const mountedId = String(mountedSession);
        if (
          summary.boundThreadId !== undefined &&
          !matchesSessionId(summary.boundThreadId, mountedId)
        ) {
          return false;
        }
        openOrFocusCollabTab(mountedId, summary);
        return true;
      }),
    "ui-sidebar-browser.collab-auto-open",
  );

  ctx.inject(["remote"], (scope) => {
    void collabStore.refreshFromServer();
    void refreshChromeExtensionStatus();
    scope.effect(
      () =>
        scope.remote.$on(SIDEBAR_BROWSER_COLLAB_CHANGED_EVENT, (raw: unknown) => {
          const tabs = parseSidebarBrowserCollabTabsPayload(raw);
          if (tabs !== undefined) collabStore.applyServerTabs(tabs);
        }),
      "ui-sidebar-browser.collab-events",
    );
    scope.effect(
      () =>
        scope.remote.$on(CHROME_EXTENSION_CHANGED_EVENT, (raw: unknown) => {
          if (raw && typeof raw === "object" && "ipcListening" in raw) {
            chromeExtensionStatus.set(raw as ChromeExtensionStatusSnapshot);
          }
        }),
      "ui-sidebar-browser.chrome-extension-events",
    );
    scope.effect(
      () =>
        scope.on("connection/reset", () => {
          void collabStore.refreshFromServer();
          void refreshChromeExtensionStatus();
        }),
      "ui-sidebar-browser.collab-reconnect",
    );
  });

  ctx.effect(
    () =>
      observeCollabBrowserFocus({
        mounted: ctx.sidebarRight.mounted,
        expanded: ctx.sidebarRight.expanded,
        activeTab: ctx.sidebarRight.activeTab,
        activeTabHost: ctx.sidebarRight.activeTabHost,
        collabStore,
        inspectActiveTab: (sessionId, tabId) => {
          const sessionKey = String(sessionId);
          const binding = collabStore.findBindingForTabId(sessionKey, tabId);
          let navParams:
            | {
                readonly tabKey?: string;
                readonly collabTab?: boolean;
                readonly attachOnly?: boolean;
              }
            | undefined;
          try {
            navParams = ctx.sidebarRight.tabDomain
              .occurrence(sessionId, { id: tabId })
              .navigation.getSnapshot().params as typeof navParams;
          } catch {
            navParams = undefined;
          }
          const liveByTab = sessionBrowserStores.get(sessionKey)?.getSnapshot().byTab;
          const saved = (liveByTab ?? readPersistedBrowserTabStates(sessionKey))?.[tabId];
          const tabKey = binding?.tabKey ?? navParams?.tabKey ?? saved?.remoteTabKey;
          const summary = collabStore.getSummaryForTab(sessionKey, tabId, tabKey);
          return {
            collabTab:
              summary?.collabTab === true ||
              (navParams?.collabTab !== undefined
                ? navParams.collabTab
                : saved?.collabTab === true || isCollabTabKey(tabKey)),
            attachOnly: navParams?.attachOnly === true,
            ...(tabKey === undefined ? {} : { tabKey }),
            ...(summary?.controlMode === undefined ? {} : { controlMode: summary.controlMode }),
          };
        },
        setRightbarFocus: (policy) => {
          ctx.sidebarRight.setRightbarFocus(policy);
        },
      }),
    "ui-sidebar-browser.collab-focus",
  );

  ctx.effect(
    () =>
      ctx.slots.inject("conversation.input.dock", () =>
        ctx.slots.register(
          {
            name: "conversation.input.dock",
            id: "sidebar-browser-collab",
            order: 4,
            locale: namespace,
            inject: () => ({
              collabStore,
              sidebarExpanded: ctx.sidebarRight.expanded,
              sidebarActiveTab: ctx.sidebarRight.activeTab,
              onRevealTab: openOrFocusCollabTab,
            }),
          },
          SidebarBrowserControlDock,
        ),
      ),
    "ui-sidebar-browser.collab-dock",
  );

  const toggleFullscreen = (element?: Element | null): void => {
    const target = ctx.sidebarRight.commandTarget(element);
    if (target !== undefined) ctx.sidebarRight.toggleFullscreen(target);
  };

  const attachElementToSession = (
    sessionId: BrowserBodyProps["sessionId"],
    annotation: BrowserElementAnnotation,
  ): void => {
    const conversation = ctx.get("conversation");
    const sessions = ctx.get("sessions");
    if (conversation === undefined || sessions === undefined) return;
    const binding = sessions.binding(sessionId);
    if (binding === undefined || binding.session.getSnapshot().removed) return;
    let sessionInput;
    try {
      sessionInput = conversation.input.for(binding.ctx);
    } catch {
      return;
    }
    const result = sessionInput.addBrowserAnnotation(annotation);
    if (result.status === "limit") {
      sessionInput.notify(
        "error",
        t("annotate.limitReached", { max: String(MAX_BROWSER_ANNOTATIONS) }),
      );
      return;
    }
    if (result.status !== "invalid" && shouldAutoFocusTextInput()) {
      sessionInput.focus();
    }
  };

  const installFrames = (
    scope: Context,
    factory: (sessionId: BrowserBodyProps["sessionId"]) => BrowserPageFactory,
  ): void => {
    const controllers = new Map<
      BrowserBodyProps["sessionId"],
      BrowserInjected & {
        readonly collabStore: SidebarBrowserCollabStore;
        readonly toggleFullscreen: (element?: Element | null) => void;
        readonly chromeExtension: BrowserChromeExtensionBridge;
        readonly viewportBridge: BrowserViewportBridge;
      }
    >();
    scope.effect(
      () => async () => {
        const pending = [...controllers.values()].map((controller) => controller.dispose());
        controllers.clear();
        await Promise.all(pending);
      },
      "ui-sidebar-browser.frames",
    );
    scope.effect(
      () =>
        scope.slots.inject("sidebar.right.pane.tab", () =>
          scope.slots.register(
            {
              name: "sidebar.right.pane.tab",
              key: BROWSER_ID,
              locale: namespace,
              store,
              inject: (sessionId, actions) => {
                const existing = controllers.get(sessionId);
                if (existing !== undefined) {
                  existing.rebind(actions);
                  return existing;
                }
                const controller = {
                  ...createBrowserControllers(
                    actions,
                    factory(sessionId),
                    (tabId) =>
                      openTabs
                        .getSnapshot()
                        .some((tab) => tab.sessionId === sessionId && tab.tabId === tabId),
                    preferences,
                    (annotation) => {
                      attachElementToSession(sessionId, annotation);
                    },
                  ),
                  collabStore,
                  toggleFullscreen,
                  chromeExtension: chromeExtensionBridge,
                  viewportBridge,
                };
                controllers.set(sessionId, controller);
                return controller;
              },
            },
            BrowserBody,
          ),
        ),
      "ui-sidebar-browser.body",
    );
  };
  const onTouchTakeover = (): void => {
    triggerMobileHapticImpact("light");
  };
  const createStreamRemotePage = (
    sessionId: BrowserBodyProps["sessionId"],
    options: BrowserPageOptions,
  ) => {
    const attachOnly = isAttachOnlyPageOptions(options);
    return createRemotePage(
      options,
      resolveRemoteTabKey(sessionId, options),
      t("remote.input"),
      direct,
      String(sessionId),
      {
        forceStream: true,
        collabTab: isCollabPageOptions(options),
        ...(options.createdByAgent === undefined ? {} : { createdByAgent: options.createdByAgent }),
        ...(attachOnly ? { attachOnly: true } : {}),
        collabStore,
        onTouchTakeover,
      },
    );
  };
  if (desktop !== undefined) {
    ctx.inject(["workspaces"], (scope) => {
      installFrames(scope, (sessionId) => (options) => {
        if (usesRemoteStreamPage(options)) return createStreamRemotePage(sessionId, options);
        return createElectronPage(options, desktop, (signal) =>
          browserWorkspace(scope.workspaces.list, sessionId, signal),
        );
      });
    });
  } else if (tauriBridge !== undefined) {
    installFrames(ctx, (sessionId) => (options) => {
      if (usesRemoteStreamPage(options)) return createStreamRemotePage(sessionId, options);
      return createTauriPage(
        options,
        `${String(sessionId)}:${options.tabId}`,
        String(sessionId),
        tauriBridge,
      );
    });
  } else {
    installFrames(ctx, (sessionId) => (options) => {
      const collab = isCollabPageOptions(options);
      const attachOnly = isAttachOnlyPageOptions(options);
      return createRemotePage(
        options,
        resolveRemoteTabKey(sessionId, options),
        t("remote.input"),
        direct,
        String(sessionId),
        {
          forceStream: collab || attachOnly,
          collabTab: collab,
          ...(options.createdByAgent === undefined
            ? {}
            : { createdByAgent: options.createdByAgent }),
          ...(attachOnly ? { attachOnly: true } : {}),
          collabStore,
          onTouchTakeover,
        },
      );
    });
  }
  ctx.effect(
    () =>
      ctx.slots.inject("sidebar.right.pane.tab.title", () =>
        ctx.slots.register(
          {
            name: "sidebar.right.pane.tab.title",
            key: BROWSER_ID,
            store,
            inject: () => ({ collabStore }),
          },
          BrowserTitle,
        ),
      ),
    "ui-sidebar-browser.title",
  );
}
