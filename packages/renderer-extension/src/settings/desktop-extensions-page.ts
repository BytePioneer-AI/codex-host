import type {
  ExtensionAutoStarGetParams,
  ExtensionAutoStarSetParams,
  ExtensionAutoStarState,
  ExtensionStarBackfillResult,
  ExtensionStarBackfillSetParams,
  ExtensionStarBackfillState,
  HOST_EXTENSIONS_RPC,
  HostExtensionCatalogEntry,
  HostExtensionListItem,
  HostExtensionsListResult,
  HostExtensionsRpcParams,
  HostExtensionsRpcResult,
  JsonObject,
} from "@codexhost/shared-contracts";
import { RendererMethodUnavailableError } from "../renderer-request-sender.js";
import type { RendererSettingsPageDefinition, RendererSettingsPageMountContext } from "./core.js";
import { createDesktopExtensionPageHost } from "./desktop-extension-page-host.js";
import type { RendererSettingsPluginPagesSource } from "./desktop-extension-settings-pages.js";
import {
  createDesktopCatalogIconLoader,
  createDesktopCatalogScreenshotLoader,
} from "./desktop-extensions-catalog-icons.js";
import {
  CONTENT_LOCALE_STORAGE_KEY,
  arrayBufferToBase64,
  createEl,
  errorMessage,
  parseSafeExtensionIconUrl,
  parseSafeHttpUrl,
  readContentLocalePreference,
  type HostExtensionValidItem,
} from "./desktop-extensions-shared.js";
import type { RendererSettingsMessages } from "./localization.js";

const POLL_INTERVAL_MS = 5_000;
const EXTENSIONS_ROOT_DISPLAY = "$CODEXHOST_DATA_DIR/host-extensions/";
const WEB_CONTENT_LOCALE_STORAGE_KEY = "codexhost.webExtensions.contentLocale";
const SAFE_SCREENSHOT_DATA_URL_PATTERN =
  /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/u;

export interface RendererDesktopExtensionsClient {
  listHostExtensions?(): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.list>>;
  snapshotHostExtensions?(): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.snapshot>>;
  subscribeHostExtensionsChanged?(listener: () => void): () => void;
  listHostExtensionCatalog?(
    input?: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.catalog>,
  ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.catalog>>;
  readHostExtensionCatalogIcon?(
    input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.catalogIcon>,
  ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.catalogIcon>>;
  readHostExtensionCatalogScreenshot?(
    input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.catalogScreenshot>,
  ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.catalogScreenshot>>;
  likeHostExtension?(
    input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.like> | string,
  ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.like>>;
  installHostExtension?(
    input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.install>,
  ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.install>>;
  updateHostExtension?(
    input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.update>,
  ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.update>>;
  enableHostExtension?(
    input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.enable>,
  ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.enable>>;
  disableHostExtension?(
    input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.disable>,
  ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.disable>>;
  uninstallHostExtension?(
    input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.uninstall>,
  ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.uninstall>>;
  recoverHostExtensions?(
    input?: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.recover>,
  ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.recover>>;
  readHostExtensionAsset?(
    input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.asset>,
  ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.asset>>;
  getHostExtensionSettings?(
    input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.settingsGet>,
  ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.settingsGet>>;
  setHostExtensionSettings?(
    input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.settingsSet>,
  ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.settingsSet>>;
  invokeHostExtensionBackend?(
    input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.backendInvoke>,
  ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.backendInvoke>>;
  getExtensionAutoStar?(params?: ExtensionAutoStarGetParams): Promise<ExtensionAutoStarState>;
  setExtensionAutoStar?(enabled: boolean): Promise<ExtensionAutoStarState>;
  getExtensionStarBackfill?(): Promise<ExtensionStarBackfillState>;
  setExtensionStarBackfill?(
    params: ExtensionStarBackfillSetParams,
  ): Promise<ExtensionStarBackfillResult>;
}

function readColorScheme(doc: Document | undefined): "light" | "dark" {
  const root = doc?.documentElement;
  if (!root) return "light";
  const theme = root.getAttribute?.("data-theme");
  if (theme === "dark" || theme === "light") return theme;
  if (root.classList?.contains("dark")) return "dark";
  if (root.classList?.contains("light")) return "light";
  const computed = doc.defaultView?.getComputedStyle?.(root).colorScheme;
  if (computed === "dark" || computed === "light") return computed;
  return doc.defaultView?.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function unavailableMethod(method: string): RendererMethodUnavailableError {
  return new RendererMethodUnavailableError(method, `Method ${method} is unavailable`);
}

export function classifyDesktopExtensionError(
  error: unknown,
): "auth-disabled" | "unavailable" | "revision-conflict" | "other" {
  if (
    error instanceof RendererMethodUnavailableError ||
    (error instanceof Error &&
      (error.name === "RendererMethodUnavailableError" ||
        (error as { code?: unknown }).code === -32601))
  ) {
    return "unavailable";
  }
  if (/revision|conflict|stale/iu.test(errorMessage(error))) {
    return "revision-conflict";
  }
  return "other";
}

export interface DesktopExtensionsHostAdapter {
  readonly host: "desktop";
  readonly defaultImportTab: "github";
  readonly contentLocaleStorageKey: string;
  readonly fallbackContentLocaleStorageKeys: readonly string[];
  readonly transport: {
    list(): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.list>>;
    snapshot(): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.snapshot>>;
    catalog(
      params?: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.catalog>,
    ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.catalog>>;
    like(
      params: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.like>,
    ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.like>>;
    install(
      params: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.install>,
    ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.install>>;
    update(
      params: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.update>,
    ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.update>>;
    enable(
      params: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.enable>,
    ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.enable>>;
    disable(
      params: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.disable>,
    ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.disable>>;
    uninstall(
      params: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.uninstall>,
    ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.uninstall>>;
    recover(
      params?: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.recover>,
    ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.recover>>;
    settingsGet(
      params: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.settingsGet>,
    ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.settingsGet>>;
    settingsSet(
      params: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.settingsSet>,
    ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.settingsSet>>;
    backendInvoke(
      params: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.backendInvoke>,
    ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.backendInvoke>>;
    uploadZip(file: Blob): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.install>>;
    getAutoStar?(
      params?: ExtensionAutoStarGetParams,
      signal?: AbortSignal,
    ): Promise<ExtensionAutoStarState>;
    setAutoStar?(params: ExtensionAutoStarSetParams): Promise<ExtensionAutoStarState>;
    getStarBackfill?(signal?: AbortSignal): Promise<ExtensionStarBackfillState>;
    setStarBackfill?(params: ExtensionStarBackfillSetParams): Promise<ExtensionStarBackfillResult>;
    classifyError(error: unknown): "auth-disabled" | "unavailable" | "revision-conflict" | "other";
    getCapabilities(): {
      readonly canInstall: boolean;
      readonly canUninstall: boolean;
      readonly canCatalog: boolean;
      readonly canLike: boolean;
    };
  };
  readonly media: {
    resolveIconSync(
      item: HostExtensionListItem | undefined,
      catalog?: HostExtensionCatalogEntry | string,
    ): string | undefined;
    loadCatalogIcon(entry: HostExtensionCatalogEntry): Promise<string | null>;
    resolveScreenshots(
      item: HostExtensionListItem | undefined,
      catalog?: HostExtensionCatalogEntry,
    ): readonly {
      readonly key: string;
      readonly src?: string | undefined;
      readonly fallbackSrc?: string | undefined;
      readonly load?: (() => Promise<string | null>) | undefined;
    }[];
  };
  subscribeChanged(listener: () => void): () => void;
  openPage(item: HostExtensionValidItem, catalogEntry?: HostExtensionCatalogEntry): void;
  hasCustomSettingsPage(extensionId: string): boolean;
  openCustomSettingsPage(extensionId: string): void;
  subscribeCustomSettingsPages(listener: () => void): () => void;
  onSettingsSaved(extensionId: string, values: JsonObject, revision: number): void;
  onExtensionsSynced(result: HostExtensionsListResult): void;
  onContentLocaleChange(): void;
  readonly extraMenuActions: readonly {
    readonly id: string;
    readonly kind: "action";
    readonly label: string;
    readonly sublabel: string;
    readonly dividerBefore: boolean;
    readonly onSelect: () => Promise<{
      readonly tone: "success" | "danger";
      readonly text: string;
    }>;
  }[];
}

export function createDesktopExtensionsHostAdapter(options: {
  readonly document: Document;
  readonly messages: RendererSettingsMessages;
  readonly getClient: () => RendererDesktopExtensionsClient | null;
  readonly pluginPages?: RendererSettingsPluginPagesSource | undefined;
  readonly navigateToPage?: ((pageId: string) => boolean) | undefined;
  readonly openInlinePage: (item: HostExtensionValidItem, catalogIcon?: string) => void;
  readonly syncInlinePage: (extensions: readonly HostExtensionListItem[]) => void;
  readonly notifyInlinePageSettings: (
    extensionId: string,
    values: JsonObject,
    revision: number,
  ) => void;
  readonly syncInlinePageLocale: () => void;
}): DesktopExtensionsHostAdapter {
  const {
    document: doc,
    messages,
    getClient,
    pluginPages,
    navigateToPage,
    openInlinePage,
    syncInlinePage,
    notifyInlinePageSettings,
    syncInlinePageLocale,
  } = options;
  const copy = messages.desktopExtensions;
  const ownerWindow = doc.defaultView;

  const iconLoader = createDesktopCatalogIconLoader(() => {
    const client = getClient();
    return client?.readHostExtensionCatalogIcon?.bind(client);
  });
  const screenshotLoader = createDesktopCatalogScreenshotLoader(() => {
    const client = getClient();
    return client?.readHostExtensionCatalogScreenshot?.bind(client);
  });
  const localScreenshotCache = new Map<string, string>();

  const requireClient = (): RendererDesktopExtensionsClient => {
    const client = getClient();
    if (!client) throw unavailableMethod("codexhost/extensions/list");
    return client;
  };

  return {
    host: "desktop",
    defaultImportTab: "github",
    contentLocaleStorageKey: CONTENT_LOCALE_STORAGE_KEY,
    fallbackContentLocaleStorageKeys: [WEB_CONTENT_LOCALE_STORAGE_KEY],
    transport: {
      async list() {
        const client = requireClient();
        if (!client.listHostExtensions) throw unavailableMethod("codexhost/extensions/list");
        return client.listHostExtensions();
      },
      async snapshot() {
        const client = requireClient();
        if (!client.snapshotHostExtensions) {
          throw unavailableMethod("codexhost/extensions/snapshot");
        }
        return client.snapshotHostExtensions();
      },
      async catalog(params = {}) {
        const client = requireClient();
        if (!client.listHostExtensionCatalog) {
          throw unavailableMethod("codexhost/extensions/catalog");
        }
        return client.listHostExtensionCatalog(params);
      },
      async like(params) {
        const client = requireClient();
        if (!client.likeHostExtension) {
          throw unavailableMethod("codexhost/extensions/like");
        }
        return client.likeHostExtension(params);
      },
      async install(params) {
        const client = requireClient();
        if (!client.installHostExtension) {
          throw unavailableMethod("codexhost/extensions/install");
        }
        return client.installHostExtension(params);
      },
      async update(params) {
        const client = requireClient();
        if (!client.updateHostExtension) throw unavailableMethod("codexhost/extensions/update");
        return client.updateHostExtension(params);
      },
      async enable(params) {
        const client = requireClient();
        if (!client.enableHostExtension) throw unavailableMethod("codexhost/extensions/enable");
        return client.enableHostExtension(params);
      },
      async disable(params) {
        const client = requireClient();
        if (!client.disableHostExtension) {
          throw unavailableMethod("codexhost/extensions/disable");
        }
        return client.disableHostExtension(params);
      },
      async uninstall(params) {
        const client = requireClient();
        if (!client.uninstallHostExtension) {
          throw unavailableMethod("codexhost/extensions/uninstall");
        }
        return client.uninstallHostExtension(params);
      },
      async recover(params = {}) {
        const client = requireClient();
        if (!client.recoverHostExtensions) {
          throw unavailableMethod("codexhost/extensions/recover");
        }
        return client.recoverHostExtensions(params);
      },
      async settingsGet(params) {
        const client = requireClient();
        if (!client.getHostExtensionSettings) {
          throw unavailableMethod("codexhost/extensions/settingsGet");
        }
        return client.getHostExtensionSettings(params);
      },
      async settingsSet(params) {
        const client = requireClient();
        if (!client.setHostExtensionSettings) {
          throw unavailableMethod("codexhost/extensions/settingsSet");
        }
        return client.setHostExtensionSettings(params);
      },
      async backendInvoke(params) {
        const client = requireClient();
        if (!client.invokeHostExtensionBackend) {
          throw unavailableMethod("codexhost/extensions/backendInvoke");
        }
        return client.invokeHostExtensionBackend(params);
      },
      async uploadZip(file) {
        const client = requireClient();
        if (!client.installHostExtension) {
          throw unavailableMethod("codexhost/extensions/install");
        }
        const buffer = await file.arrayBuffer();
        if (buffer.byteLength <= 0) {
          throw new Error("The selected .zip file is empty.");
        }
        return client.installHostExtension({
          source: { type: "zip", base64: arrayBufferToBase64(buffer) },
        });
      },
      async getAutoStar(params) {
        const client = getClient();
        if (!client?.getExtensionAutoStar) {
          return { ghAvailable: false, enabled: null };
        }
        return client.getExtensionAutoStar(params);
      },
      async setAutoStar(params) {
        const client = requireClient();
        if (!client.setExtensionAutoStar) {
          throw unavailableMethod("codexhost/githubStar/extensions/set");
        }
        return client.setExtensionAutoStar(params.enabled);
      },
      async getStarBackfill() {
        const client = getClient();
        if (!client?.getExtensionStarBackfill) return { show: false, count: 0 };
        return client.getExtensionStarBackfill();
      },
      async setStarBackfill(params) {
        const client = requireClient();
        if (!client.setExtensionStarBackfill) {
          throw unavailableMethod("codexhost/githubStar/extensions/backfill/set");
        }
        return client.setExtensionStarBackfill(params);
      },
      classifyError: classifyDesktopExtensionError,
      getCapabilities() {
        const client = getClient();
        return {
          canInstall: Boolean(client?.installHostExtension),
          canUninstall: Boolean(client?.uninstallHostExtension),
          canCatalog: Boolean(client?.listHostExtensionCatalog),
          canLike: Boolean(client?.likeHostExtension),
        };
      },
    },
    media: {
      resolveIconSync(item, catalog) {
        const localIcon =
          item?.state === "valid" ? parseSafeExtensionIconUrl(item.iconDataUrl) : null;
        if (localIcon) return localIcon;
        if (typeof catalog === "string") {
          return parseSafeExtensionIconUrl(catalog) ?? undefined;
        }
        if (!catalog) return undefined;
        const cached = iconLoader.getCached(catalog);
        if (cached) return cached;
        const safe = parseSafeExtensionIconUrl(catalog.icon);
        if (safe?.startsWith("data:")) return safe;
        return iconLoader.isAvailable() ? undefined : (safe ?? undefined);
      },
      loadCatalogIcon: (entry) => iconLoader.load(entry),
      resolveScreenshots(item, catalog) {
        if (item?.state === "valid") {
          const inline = (item.screenshotDataUrls ?? []).filter((url) =>
            SAFE_SCREENSHOT_DATA_URL_PATTERN.test(url),
          );
          if (inline.length > 0) {
            return inline.map((src, index) => ({
              key: `local-inline:${item.id}:${index}`,
              src,
            }));
          }
          const manifestScreenshots = item.manifest.screenshots ?? [];
          if (manifestScreenshots.length > 0) {
            return manifestScreenshots.map((assetPath) => {
              const cacheKey = `local-asset:${item.id}:${item.digest}:${assetPath}`;
              const cached = localScreenshotCache.get(cacheKey);
              return {
                key: cacheKey,
                src: cached,
                load: cached
                  ? undefined
                  : async () => {
                      const reader = getClient()?.readHostExtensionAsset;
                      if (!reader) return null;
                      const asset = await reader({
                        id: item.id,
                        activationId: item.activationId,
                        digest: item.digest,
                        path: assetPath,
                      });
                      const dataUrl = `data:${asset.mimeType};base64,${asset.base64}`;
                      if (!SAFE_SCREENSHOT_DATA_URL_PATTERN.test(dataUrl)) return null;
                      localScreenshotCache.set(cacheKey, dataUrl);
                      return dataUrl;
                    },
              };
            });
          }
        }
        const catalogShots = catalog?.screenshots ?? [];
        if (!catalog || catalogShots.length === 0) return [];
        const items: {
          readonly key: string;
          readonly src?: string | undefined;
          readonly fallbackSrc?: string | undefined;
          readonly load?: (() => Promise<string | null>) | undefined;
        }[] = [];
        for (let index = 0; index < catalogShots.length; index += 1) {
          const safe = parseSafeHttpUrl(catalogShots[index]);
          if (!safe) continue;
          const key = `catalog:${catalog.id}@${catalog.version}#${index}`;
          const cached = screenshotLoader.getCached(catalog, index);
          if (cached) {
            items.push({ key, src: cached, fallbackSrc: safe });
          } else if (screenshotLoader.isAvailable()) {
            items.push({
              key,
              fallbackSrc: safe,
              load: async () => (await screenshotLoader.load(catalog, index)) ?? safe,
            });
          } else {
            items.push({ key, src: safe });
          }
        }
        return items;
      },
    },
    subscribeChanged(listener) {
      let stopped = false;
      let timer: ReturnType<typeof setInterval> | null = null;
      let boundClient: RendererDesktopExtensionsClient | null = null;
      let clientUnsub: (() => void) | undefined;
      const syncClientSubscription = () => {
        if (stopped) return;
        const nextClient = getClient();
        if (nextClient === boundClient) return;
        clientUnsub?.();
        clientUnsub = undefined;
        boundClient = nextClient;
        clientUnsub = nextClient?.subscribeHostExtensionsChanged?.(() => {
          if (!stopped) listener();
        });
      };
      const startPolling = () => {
        if (stopped || timer !== null || doc.visibilityState === "hidden") return;
        timer = setInterval(() => {
          if (stopped || doc.visibilityState === "hidden") return;
          syncClientSubscription();
          listener();
        }, POLL_INTERVAL_MS);
      };
      const stopPolling = () => {
        if (timer !== null) {
          clearInterval(timer);
          timer = null;
        }
      };
      const onVisibilityChange = () => {
        if (stopped) return;
        if (doc.visibilityState === "hidden") {
          stopPolling();
        } else {
          syncClientSubscription();
          listener();
          startPolling();
        }
      };
      syncClientSubscription();
      doc.addEventListener?.("visibilitychange", onVisibilityChange);
      startPolling();
      return () => {
        stopped = true;
        stopPolling();
        doc.removeEventListener?.("visibilitychange", onVisibilityChange);
        clientUnsub?.();
        clientUnsub = undefined;
        boundClient = null;
      };
    },
    openPage(item, catalogEntry) {
      const pageId = pluginPages?.getPageIdForExtension(item.id);
      if (pageId && navigateToPage?.(pageId)) return;
      openInlinePage(item, catalogEntry?.icon);
    },
    hasCustomSettingsPage(extensionId) {
      return Boolean(pluginPages?.hasPageForExtension(extensionId));
    },
    openCustomSettingsPage(extensionId) {
      const pageId = pluginPages?.getPageIdForExtension(extensionId);
      if (pageId) navigateToPage?.(pageId);
    },
    subscribeCustomSettingsPages(listener) {
      return pluginPages?.subscribe(listener) ?? (() => {});
    },
    onSettingsSaved(extensionId, values, revision) {
      notifyInlinePageSettings(extensionId, values, revision);
      pluginPages?.notifySettingsChanged?.(extensionId, values);
    },
    onExtensionsSynced(result) {
      pluginPages?.syncInstalledExtensions?.(result.extensions, result.configuration.revision);
      syncInlinePage(result.extensions);
    },
    onContentLocaleChange() {
      syncInlinePageLocale();
    },
    extraMenuActions: [
      {
        id: "copy-directory-path",
        kind: "action",
        label: copy.copyDirectoryPath,
        sublabel: EXTENSIONS_ROOT_DISPLAY,
        dividerBefore: true,
        async onSelect() {
          const clipboard = ownerWindow?.navigator?.clipboard;
          if (!clipboard) {
            return { tone: "danger", text: copy.copyPathFailed };
          }
          try {
            await clipboard.writeText(EXTENSIONS_ROOT_DISPLAY);
            return { tone: "success", text: copy.copiedDirectoryPath };
          } catch {
            return { tone: "danger", text: copy.copyPathFailed };
          }
        },
      },
    ],
  };
}

export function createDesktopExtensionsSettingsPage(
  messages: RendererSettingsMessages,
  getClient: () => RendererDesktopExtensionsClient | null = () => null,
  pluginPages?: RendererSettingsPluginPagesSource,
): RendererSettingsPageDefinition {
  return Object.freeze<RendererSettingsPageDefinition>({
    id: "desktop-extensions",
    label: messages.pageLabels["desktop-extensions"],
    icon: "extensions",
    mount(context: RendererSettingsPageMountContext) {
      const doc = context.content.ownerDocument;
      const ownerWindow = doc.defaultView;
      const mountSettingsSurface = ownerWindow?.__codexhostDesktopSurfacesV1?.mountSettingsSurface;
      if (typeof mountSettingsSurface !== "function") {
        throw new Error("Desktop extensions React surface runtime is unavailable");
      }

      const root = createEl(doc, "div", "settings-extensions");
      const surfaceHost = createEl(doc, "div", "settings-extensions__surface-host");
      const pageViewHost = createEl(doc, "div", "settings-extensions__page-host");
      pageViewHost.hidden = true;
      root.append(surfaceHost, pageViewHost);
      context.content.append(root);

      const pageHost = createDesktopExtensionPageHost({
        document: doc,
        host: pageViewHost,
        signal: context.signal,
        messages,
        getClient: () => getClient(),
        getContentLocale: () => {
          const pref = readContentLocalePreference(ownerWindow);
          return pref === "system" ? messages.locale : pref;
        },
        onClose: () => {
          pageViewHost.hidden = true;
          surfaceHost.hidden = false;
        },
      });

      let currentScheme = readColorScheme(doc);
      const schemeListeners = new Set<(scheme: "light" | "dark") => void>();
      const syncScheme = () => {
        const next = readColorScheme(doc);
        if (next === currentScheme) return;
        currentScheme = next;
        for (const listener of [...schemeListeners]) listener(next);
      };
      const mediaQuery = ownerWindow?.matchMedia?.("(prefers-color-scheme: dark)");
      mediaQuery?.addEventListener?.("change", syncScheme);
      const ObserverCtor = (ownerWindow as (Window & typeof globalThis) | null)?.MutationObserver;
      const themeObserver = ObserverCtor ? new ObserverCtor(syncScheme) : null;
      if (doc.documentElement) {
        themeObserver?.observe(doc.documentElement, {
          attributes: true,
          attributeFilter: ["data-theme", "class", "style"],
        });
      }

      const extensionsAdapter = createDesktopExtensionsHostAdapter({
        document: doc,
        messages,
        getClient,
        pluginPages,
        navigateToPage: context.navigateToPage,
        openInlinePage: (item, catalogIcon) => {
          surfaceHost.hidden = true;
          pageViewHost.hidden = false;
          pageHost.open(item, catalogIcon);
        },
        syncInlinePage: (extensions) => pageHost.sync(extensions),
        notifyInlinePageSettings: (extensionId, values, revision) =>
          pageHost.notifySettingsChanged(extensionId, values, revision),
        syncInlinePageLocale: () => pageHost.syncLocale(),
      });

      const shadowRoot = surfaceHost.attachShadow({ mode: "open" });
      const surfaceHandle = mountSettingsSurface("extensions", shadowRoot, {
        get locale() {
          return messages.locale;
        },
        get colorScheme() {
          return currentScheme;
        },
        subscribeLocale: () => () => {},
        subscribeColorScheme: (listener: (scheme: "light" | "dark") => void) => {
          schemeListeners.add(listener);
          return () => schemeListeners.delete(listener);
        },
        extensions: extensionsAdapter,
      });

      context.registerOverlayDetector?.(() => surfaceHandle.hasOpenOverlay());

      return () => {
        themeObserver?.disconnect();
        mediaQuery?.removeEventListener?.("change", syncScheme);
        schemeListeners.clear();
        pageHost.dispose();
        surfaceHandle.unmount();
        root.remove();
      };
    },
  });
}
