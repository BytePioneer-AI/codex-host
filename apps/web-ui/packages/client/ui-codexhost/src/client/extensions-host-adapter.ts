/**
 * Host-agnostic adapter contract for the unified Plugins marketplace UI.
 *
 * Keeps Web (`POST api/ch/v1/rpc`, HTTP media proxy, NDJSON events) and Codex Desktop
 * (`RendererModelClient` IPC, base64 data-URL loaders, dynamic settings pages) cleanly
 * separated while sharing a single React implementation.
 */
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
import { subscribeHostExtensionEvents } from "./host-extensions-events.ts";
import {
  hostExtensionsApi,
  isHostExtensionAuthDisabledError,
  isHostExtensionRevisionConflictError,
  isHostExtensionUnavailableError,
} from "./web-native-extension-management-api.ts";
import {
  resolveHostIconUrl,
  resolveScreenshotSources,
  type ExtensionLocale,
  type HostExtensionValidItem,
  type Translate,
} from "./web-extensions-helpers.ts";

export type ExtensionsHostKind = "web" | "desktop";
export type ExtensionsErrorKind = "auth-disabled" | "unavailable" | "revision-conflict" | "other";
export type ExtensionsImportTab = "zip" | "github" | "localDir";
export type ExtensionsContentLocalePreference = "system" | ExtensionLocale;

export interface ExtensionsFeedback {
  readonly tone: "success" | "warning" | "danger";
  readonly text: string;
}

export interface ExtensionsUploadZipOptions {
  readonly id?: string | undefined;
  readonly expectedDigest?: string | undefined;
  readonly expectedActivationId?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface ExtensionsTransportCapabilities {
  readonly canInstall?: boolean | undefined;
  readonly canUninstall?: boolean | undefined;
  readonly canCatalog?: boolean | undefined;
  readonly canLike?: boolean | undefined;
}

export interface ExtensionsTransport {
  list(signal?: AbortSignal): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.list>>;
  snapshot?(
    signal?: AbortSignal,
  ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.snapshot>>;
  catalog(
    params?: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.catalog>,
    signal?: AbortSignal,
  ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.catalog>>;
  like?(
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
    signal?: AbortSignal,
  ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.settingsGet>>;
  settingsSet(
    params: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.settingsSet>,
  ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.settingsSet>>;
  backendInvoke?(
    params: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.backendInvoke>,
    signal?: AbortSignal,
  ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.backendInvoke>>;
  uploadZip(
    file: File,
    options?: ExtensionsUploadZipOptions,
  ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.install>>;
  getAutoStar?(
    params?: ExtensionAutoStarGetParams,
    signal?: AbortSignal,
  ): Promise<ExtensionAutoStarState>;
  setAutoStar?(params: ExtensionAutoStarSetParams): Promise<ExtensionAutoStarState>;
  /** One-time prompt to star repositories of plugins installed earlier. */
  getStarBackfill?(signal?: AbortSignal): Promise<ExtensionStarBackfillState>;
  setStarBackfill?(params: ExtensionStarBackfillSetParams): Promise<ExtensionStarBackfillResult>;
  classifyError(error: unknown): ExtensionsErrorKind;
  getCapabilities?(): ExtensionsTransportCapabilities;
}

export interface ExtensionsScreenshotItem {
  readonly key: string;
  readonly src?: string | undefined;
  readonly fallbackSrc?: string | undefined;
  readonly load?: (() => Promise<string | null>) | undefined;
}

export interface ExtensionsMediaResolver {
  resolveIconSync(
    item: HostExtensionListItem | undefined,
    catalog?: HostExtensionCatalogEntry | string,
  ): string | undefined;
  loadCatalogIcon?(entry: HostExtensionCatalogEntry): Promise<string | null>;
  resolveScreenshots(
    item: HostExtensionListItem | undefined,
    catalog?: HostExtensionCatalogEntry,
  ): readonly ExtensionsScreenshotItem[];
}

export type ExtensionsExtraMenuAction =
  | {
      readonly id: string;
      readonly kind: "link";
      readonly label: string;
      readonly href: string;
      readonly sublabel?: string | undefined;
      readonly dividerBefore?: boolean | undefined;
    }
  | {
      readonly id: string;
      readonly kind: "action";
      readonly label: string;
      readonly sublabel?: string | undefined;
      readonly dividerBefore?: boolean | undefined;
      readonly onSelect: () =>
        void | ExtensionsFeedback | null | Promise<void | ExtensionsFeedback | null>;
    };

export interface ExtensionsHostAdapter {
  readonly host: ExtensionsHostKind;
  readonly transport: ExtensionsTransport;
  readonly media: ExtensionsMediaResolver;
  readonly defaultImportTab?: ExtensionsImportTab | undefined;
  readonly contentLocaleStorageKey?: string | undefined;
  readonly fallbackContentLocaleStorageKeys?: readonly string[] | undefined;
  subscribeChanged?(listener: () => void): () => void;
  openPage?(item: HostExtensionValidItem, catalogEntry?: HostExtensionCatalogEntry): void;
  hasCustomSettingsPage?(extensionId: string): boolean;
  openCustomSettingsPage?(extensionId: string): void;
  subscribeCustomSettingsPages?(listener: () => void): () => void;
  onSettingsSaved?(extensionId: string, values: JsonObject, revision: number): void;
  onExtensionsSynced?(result: HostExtensionsListResult): void;
  onContentLocaleChange?(
    locale: ExtensionLocale,
    preference: ExtensionsContentLocalePreference,
  ): void;
  readonly extraMenuActions?: readonly ExtensionsExtraMenuAction[] | undefined;
}

export function classifyDefaultExtensionError(error: unknown): ExtensionsErrorKind {
  if (isHostExtensionAuthDisabledError(error)) return "auth-disabled";
  if (isHostExtensionUnavailableError(error)) return "unavailable";
  if (
    error instanceof Error &&
    (error.name === "RendererMethodUnavailableError" ||
      (error as { code?: unknown }).code === -32601)
  ) {
    return "unavailable";
  }
  if (isHostExtensionRevisionConflictError(error)) return "revision-conflict";
  return "other";
}

export const WEB_CONTENT_LOCALE_STORAGE_KEY = "codexhost.webExtensions.contentLocale";
export const DESKTOP_CONTENT_LOCALE_STORAGE_KEY = "codexhost.desktopExtensions.contentLocale";

export function readStoredContentLocalePreference(
  primaryKey: string,
  fallbackKeys: readonly string[] = [],
  storage?: Pick<Storage, "getItem"> | null,
): ExtensionsContentLocalePreference {
  try {
    const resolvedStorage =
      storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
    if (!resolvedStorage) return "system";
    for (const key of [primaryKey, ...fallbackKeys]) {
      const stored = resolvedStorage.getItem(key);
      if (stored === "system" || stored === "zh-CN" || stored === "en") return stored;
    }
  } catch {
    // Ignore restricted storage environments.
  }
  return "system";
}

export function writeStoredContentLocalePreference(
  key: string,
  preference: ExtensionsContentLocalePreference,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const resolvedStorage =
      storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
    resolvedStorage?.setItem(key, preference);
  } catch {
    // Ignore restricted storage environments.
  }
}

export const webExtensionsTransport: ExtensionsTransport = {
  list: (signal) => hostExtensionsApi.list(signal),
  snapshot: (signal) => hostExtensionsApi.snapshot(signal),
  catalog: (params, signal) => hostExtensionsApi.catalog(params, signal),
  like: (params) => hostExtensionsApi.like(params),
  install: (params) => hostExtensionsApi.install(params),
  update: (params) => hostExtensionsApi.update(params),
  enable: (params) => hostExtensionsApi.enable(params),
  disable: (params) => hostExtensionsApi.disable(params),
  uninstall: (params) => hostExtensionsApi.uninstall(params),
  recover: (params) => hostExtensionsApi.recover(params),
  settingsGet: (params, signal) => hostExtensionsApi.settingsGet(params, signal),
  settingsSet: (params) => hostExtensionsApi.settingsSet(params),
  backendInvoke: (params, signal) => hostExtensionsApi.backendInvoke(params, signal),
  uploadZip: (file, options) => hostExtensionsApi.uploadZip(file, options),
  getAutoStar: (params, signal) => hostExtensionsApi.getAutoStar(params, signal),
  setAutoStar: (params) => hostExtensionsApi.setAutoStar(params),
  getStarBackfill: (signal) => hostExtensionsApi.getStarBackfill(signal),
  setStarBackfill: (params) => hostExtensionsApi.setStarBackfill(params),
  classifyError: classifyDefaultExtensionError,
};

export const webExtensionsMediaResolver: ExtensionsMediaResolver = {
  resolveIconSync: (item, catalog) => resolveHostIconUrl(item, catalog),
  resolveScreenshots: (item, catalog) =>
    resolveScreenshotSources(item, catalog).map((source, index) => ({
      key: `${source.src}#${index}`,
      src: source.src,
      fallbackSrc: source.fallbackSrc,
    })),
};

export function createWebExtensionsHostAdapter(options: {
  readonly t: Translate;
  readonly openPage?: (item: HostExtensionValidItem) => void;
}): ExtensionsHostAdapter {
  const { t, openPage } = options;
  return {
    host: "web",
    transport: webExtensionsTransport,
    media: webExtensionsMediaResolver,
    defaultImportTab: "zip",
    contentLocaleStorageKey: WEB_CONTENT_LOCALE_STORAGE_KEY,
    fallbackContentLocaleStorageKeys: [DESKTOP_CONTENT_LOCALE_STORAGE_KEY],
    subscribeChanged: (listener) =>
      subscribeHostExtensionEvents({
        document: typeof document !== "undefined" ? document : undefined,
        onExtensionsChanged: () => listener(),
        onReconnect: () => listener(),
      }),
    openPage: openPage ? (item) => openPage(item) : undefined,
    extraMenuActions: [
      {
        id: "legacy-dsh-recovery",
        kind: "link",
        label: t("extensions.legacyDshRecovery"),
        href: "/extensions",
        dividerBefore: true,
      },
      {
        id: "builtins-only",
        kind: "link",
        label: t("extensions.builtinsOnly"),
        href: "/?extensions=off",
      },
    ],
  };
}
