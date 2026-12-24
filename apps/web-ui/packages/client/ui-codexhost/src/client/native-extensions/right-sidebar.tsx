/**
 * Right-sidebar tab bridge for Web native extensions (`api.rightSidebar`).
 *
 * Maps plain `HTMLElement` + `WebExtensionRightSidebarTabContext` renderers into
 * `ui-sidebar-right`'s native tab registry, guide page, tab body/title seats, and
 * optional top-strip shortcut slot with strict namespace isolation, icon URL
 * validation, theme/locale sync, error isolation, and full teardown on unload.
 */
import { useEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import { Tooltip, type IconProps } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-locale/client";
import type {} from "@deepseek-ai/dsh-client-ui-theme/client";
import type {
  SidebarRightStripActionOwnerProps,
  SidebarRightTabDefinition,
  TabId,
  TabRecord,
} from "@deepseek-ai/dsh-client-ui-sidebar-right/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar-right/client";
import {
  hostExtensionAssetBaseUrl,
  type HostExtensionPageColorScheme,
  type JsonValue,
  type WebExtensionActiveSession,
  type WebExtensionDispose,
  type WebExtensionLocalizedText,
  type WebExtensionRightSidebarOpenOptions,
  type WebExtensionRightSidebarTab,
  type WebExtensionRightSidebarTabContext,
} from "@codexhost/shared-contracts";
import { toExtensionLocale } from "../web-extensions-helpers.ts";
import { resolveContributionTitle } from "./contributions.ts";
import css from "./right-sidebar.module.css";

/** Host-managed prefix preventing extensions from colliding with or shadowing built-in kinds. */
export const WEB_EXTENSION_RIGHT_TAB_PREFIX = "cx-ext-right-tab:";

const MAX_TAB_ID_LENGTH = 128;
const MAX_DATA_ICON_LENGTH = 256 * 1024;
const ALLOWED_DATA_IMAGE_ICON =
  /^data:image\/(?:png|jpeg|webp|svg\+xml)(?:;(?:[a-z0-9.+-]+=[a-z0-9.+-]+|utf8))*(?:;base64)?,[\s\S]+$/iu;
const CONTROL_CHAR_PATTERN = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u;

/** Ascending guide order placing extension cards after built-in entries (files=10, terminal=20, browser=30). */
let nextRightTabGuideOrder = 100;

interface SidebarRightTabsServiceLike {
  register(definition: SidebarRightTabDefinition): () => void;
}

interface SidebarRightServiceLike {
  readonly mounted: { getSnapshot(): string | undefined };
  openTab(
    kind: string,
    options?: {
      readonly params?: unknown;
      readonly revealIfOpened?: boolean;
      readonly replaceTab?: TabId;
    },
  ): void;
  openTabIn?(
    sessionId: string,
    kind: string,
    options?: {
      readonly params?: unknown;
      readonly revealIfOpened?: boolean;
      readonly replaceTab?: TabId;
    },
  ): void;
  close(tabId: TabId): void;
  closeTabsOfKind?(kind: string): void;
  active(): TabRecord | undefined;
  isExpanded(): boolean;
  toggleExpanded(): void;
  focus(tabId: TabId): void;
  tabsIn(sessionId: string): readonly TabRecord[];
  readonly tabDomain?: {
    navigate(sessionId: string, tabId: TabId, target: { address: string; params: unknown }): void;
  };
}

interface TitleOverrideStore {
  get(key: string): string | WebExtensionLocalizedText | undefined;
  set(key: string, value: string | WebExtensionLocalizedText | null): void;
  delete(key: string): void;
  clear(): void;
  subscribe(listener: () => void): () => void;
}

function createTitleOverrideStore(): TitleOverrideStore {
  const map = new Map<string, string | WebExtensionLocalizedText>();
  const listeners = new Set<() => void>();
  const emit = (): void => {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (error) {
        console.error("[web-native-extensions] rightSidebar title listener failed", error);
      }
    }
  };
  return {
    get: (key) => map.get(key),
    set: (key, value) => {
      if (value === null) {
        if (!map.has(key)) return;
        map.delete(key);
      } else {
        map.set(key, value);
      }
      emit();
    },
    delete: (key) => {
      if (!map.delete(key)) return;
      emit();
    },
    clear: () => {
      if (map.size === 0) return;
      map.clear();
      emit();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** Compose the isolated `sidebarRightTabs` kind and slot key for one extension tab. */
export function rightSidebarTabKind(extensionId: string, tabId: string): string {
  return `${WEB_EXTENSION_RIGHT_TAB_PREFIX}${extensionId}:${tabId}`;
}

type NormalizedLocalizedText = string | { readonly en: string; readonly "zh-CN": string };

function normalizeLocalizedText(value: unknown): NormalizedLocalizedText | undefined {
  if (typeof value === "string") {
    return value.trim().length > 0 ? value : undefined;
  }
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  try {
    const raw = value as { readonly en?: unknown; readonly "zh-CN"?: unknown };
    const en = raw.en;
    const zh = raw["zh-CN"];
    if (typeof en !== "string" || en.trim().length === 0) return undefined;
    if (typeof zh !== "string" || zh.trim().length === 0) return undefined;
    return Object.freeze({ en, "zh-CN": zh });
  } catch {
    return undefined;
  }
}

function cloneJsonValue<T extends JsonValue | undefined>(value: T): T {
  if (value === undefined || value === null || typeof value !== "object") return value;
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value)) as T;
  }
}

export interface ValidateRightSidebarIconOptions {
  readonly extensionId: string;
  readonly activationId: string;
  readonly digest: string;
  readonly document?:
    | (Pick<Document, "baseURI"> & {
        readonly defaultView?: { readonly location?: { readonly origin?: string } } | null;
      })
    | null;
  readonly origin?: string | null;
}

function isHttpOrigin(value: unknown): value is string {
  return typeof value === "string" && /^https?:\/\/[^/\s]+$/iu.test(value);
}

function hasValidRelativeAssetSegments(suffix: string): boolean {
  if (suffix.length === 0) return false;
  return suffix.split("/").every((segment) => {
    if (segment.length === 0) return false;
    try {
      const decoded = decodeURIComponent(segment);
      return (
        decoded !== "." && decoded !== ".." && !decoded.includes("/") && !decoded.includes("\\")
      );
    } catch {
      return false;
    }
  });
}

/**
 * Validate an extension right-sidebar icon URL.
 *
 * Permits only same-origin asset URLs under this activation's `api.assets.url(...)` prefix or
 * restricted `data:image/(png|jpeg|webp|svg+xml)` data URLs. `document.baseURI` is only used to
 * resolve deployment subpaths when its origin matches the actual page origin (`window.location.origin`).
 */
export function validateRightSidebarIconUrl(
  icon: unknown,
  options: ValidateRightSidebarIconOptions,
): string {
  if (typeof icon !== "string") {
    throw new Error(
      `Web extension "${options.extensionId}" rightSidebar tab icon must be a string`,
    );
  }
  const trimmed = icon.trim();
  if (trimmed.length === 0 || CONTROL_CHAR_PATTERN.test(trimmed)) {
    throw new Error(
      `Web extension "${options.extensionId}" rightSidebar tab icon must be a non-empty valid URL`,
    );
  }

  if (/^data:/iu.test(trimmed)) {
    if (trimmed.length > MAX_DATA_ICON_LENGTH || !ALLOWED_DATA_IMAGE_ICON.test(trimmed)) {
      throw new Error(
        `Web extension "${options.extensionId}" rightSidebar tab icon data URL must be image/png, image/jpeg, image/webp, or image/svg+xml`,
      );
    }
    return trimmed;
  }

  if (/[\s\\]/u.test(trimmed)) {
    throw new Error(
      `Web extension "${options.extensionId}" rightSidebar tab icon URL contains disallowed characters`,
    );
  }

  const rawBasePath = hostExtensionAssetBaseUrl({
    id: options.extensionId,
    activationId: options.activationId,
    digest: options.digest,
  });
  const rawOrigin =
    options.origin !== undefined ? options.origin : options.document?.defaultView?.location?.origin;
  if (isHttpOrigin(rawOrigin)) {
    let pageOrigin: string;
    try {
      pageOrigin = new URL(rawOrigin).origin;
    } catch {
      throw new Error(
        `Web extension "${options.extensionId}" rightSidebar tab icon must use api.assets.url(...) or a permitted data:image URL`,
      );
    }
    let resolutionBase = `${pageOrigin}/`;
    const baseUri = options.document?.baseURI;
    if (typeof baseUri === "string" && /^https?:\/\//iu.test(baseUri)) {
      try {
        const parsedBase = new URL(baseUri);
        if (parsedBase.origin === pageOrigin) {
          resolutionBase = parsedBase.href;
        }
      } catch {
        // Ignore malformed baseURI and fall back to pageOrigin root.
      }
    }
    let expectedBase: URL;
    let parsed: URL;
    try {
      expectedBase = new URL(rawBasePath.replace(/^\/+/u, ""), resolutionBase);
      parsed = new URL(trimmed, resolutionBase);
    } catch {
      throw new Error(
        `Web extension "${options.extensionId}" rightSidebar tab icon must use api.assets.url(...) or a permitted data:image URL`,
      );
    }
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      expectedBase.origin !== pageOrigin ||
      parsed.origin !== pageOrigin ||
      parsed.search.length > 0 ||
      parsed.hash.length > 0 ||
      !parsed.pathname.startsWith(expectedBase.pathname) ||
      parsed.pathname.length <= expectedBase.pathname.length
    ) {
      throw new Error(
        `Web extension "${options.extensionId}" rightSidebar tab icon must use api.assets.url(...) or a permitted data:image URL`,
      );
    }
    const suffix = parsed.pathname.slice(expectedBase.pathname.length);
    if (!hasValidRelativeAssetSegments(suffix)) {
      throw new Error(
        `Web extension "${options.extensionId}" rightSidebar tab icon path is invalid`,
      );
    }
    return parsed.href;
  }

  // Opaque/non-HTTP origin fallback (e.g. about:blank in jsdom): only exact root-relative asset paths are permitted.
  if (
    trimmed.startsWith(rawBasePath) &&
    trimmed.length > rawBasePath.length &&
    !trimmed.includes("?") &&
    !trimmed.includes("#") &&
    hasValidRelativeAssetSegments(trimmed.slice(rawBasePath.length))
  ) {
    return trimmed;
  }

  throw new Error(
    `Web extension "${options.extensionId}" rightSidebar tab icon must use api.assets.url(...) or a permitted data:image URL`,
  );
}

function getSidebarRightTabsService(ctx: ClientContext): SidebarRightTabsServiceLike | undefined {
  const candidate = ctx.get("sidebarRightTabs" as never) as
    Partial<SidebarRightTabsServiceLike> | undefined;
  return typeof candidate?.register === "function"
    ? (candidate as SidebarRightTabsServiceLike)
    : undefined;
}

function getSidebarRightService(ctx: ClientContext): SidebarRightServiceLike | undefined {
  const candidate = ctx.get("sidebarRight" as never) as
    Partial<SidebarRightServiceLike> | undefined;
  return candidate?.mounted &&
    typeof candidate.mounted.getSnapshot === "function" &&
    typeof candidate.openTab === "function" &&
    typeof candidate.close === "function" &&
    typeof candidate.active === "function" &&
    typeof candidate.isExpanded === "function" &&
    typeof candidate.toggleExpanded === "function" &&
    typeof candidate.focus === "function" &&
    typeof candidate.tabsIn === "function"
    ? (candidate as SidebarRightServiceLike)
    : undefined;
}

function useHostLocale(ctx: ClientContext): string {
  return useSyncExternalStore(
    (onStoreChange) => {
      const locale = ctx.get("locale");
      return locale?.subscribe ? locale.subscribe(onStoreChange) : () => undefined;
    },
    () => ctx.get("locale")?.getLocale().active ?? "en",
    () => ctx.get("locale")?.getLocale().active ?? "en",
  );
}

function useHostColorScheme(ctx: ClientContext): HostExtensionPageColorScheme {
  return useSyncExternalStore(
    (onStoreChange) => {
      const target = ctx as unknown as {
        on?: (event: string, listener: () => void) => () => void;
      };
      return typeof target.on === "function"
        ? target.on("theme/change", onStoreChange)
        : () => undefined;
    },
    () => ctx.get("theme")?.getTheme().active.colorScheme ?? "light",
    () => ctx.get("theme")?.getTheme().active.colorScheme ?? "light",
  );
}

function DefaultExtensionTabGlyph({ size = 16, className }: IconProps): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <rect x="2.25" y="2.25" width="4.5" height="4.5" rx="1" />
      <rect x="9.25" y="2.25" width="4.5" height="4.5" rx="1" />
      <rect x="2.25" y="9.25" width="4.5" height="4.5" rx="1" />
      <rect x="9.25" y="9.25" width="4.5" height="4.5" rx="1" />
    </svg>
  );
}

function createTabIconComponent(iconUrl: string | undefined): (props: IconProps) => ReactNode {
  if (iconUrl === undefined) {
    return DefaultExtensionTabGlyph;
  }
  return function ExtensionTabImageIcon({ size = 16, className }: IconProps): ReactNode {
    return (
      <img
        src={iconUrl}
        width={size}
        height={size}
        alt=""
        aria-hidden="true"
        draggable={false}
        className={className ? `${css.iconImage} ${className}` : css.iconImage}
        style={{ width: size, height: size }}
      />
    );
  };
}

function runTabDisposerSafely(
  extensionId: string,
  tabId: string,
  disposer: WebExtensionDispose | undefined,
): void {
  if (typeof disposer !== "function") return;
  try {
    void Promise.resolve(disposer()).catch((error: unknown) => {
      console.error(
        `[web-native-extensions] rightSidebar tab cleanup failed (${extensionId}/${tabId})`,
        error,
      );
    });
  } catch (error) {
    console.error(
      `[web-native-extensions] rightSidebar tab cleanup failed (${extensionId}/${tabId})`,
      error,
    );
  }
}

function formatRenderErrorMessage(error: unknown, locale: string): string {
  const fallback = locale.startsWith("zh")
    ? "未知错误"
    : locale.startsWith("es")
      ? "Error desconocido"
      : "Unknown error";
  try {
    if (error instanceof Error) {
      return error.message.trim() || fallback;
    }
    if (typeof error === "string") {
      return error.trim() || fallback;
    }
    if (
      typeof error === "number" ||
      typeof error === "boolean" ||
      typeof error === "bigint" ||
      typeof error === "symbol"
    ) {
      return String(error);
    }
    if (error === null || error === undefined) {
      return fallback;
    }
    const text = String(error);
    return text.trim() || fallback;
  } catch {
    return fallback;
  }
}

function renderTabErrorState(container: HTMLElement, locale: string, error: unknown): void {
  const doc = container.ownerDocument;
  const isZh = locale.toLowerCase().startsWith("zh");
  const box = doc.createElement("div");
  box.className = css.errorBox;
  box.setAttribute("role", "alert");
  box.setAttribute("data-cx-web-ext-right-tab-error", "true");

  const heading = doc.createElement("p");
  heading.className = css.errorTitle;
  heading.textContent = isZh
    ? "扩展面板渲染失败"
    : locale.startsWith("es")
      ? "No se pudo mostrar el panel de la extensión"
      : "Extension panel failed to render";
  box.append(heading);

  const message = formatRenderErrorMessage(error, locale);
  const detail = doc.createElement("p");
  detail.className = css.errorDetail;
  detail.textContent = message;
  box.append(detail);

  container.replaceChildren(box);
}

interface RegisteredRightSidebarTabRecord {
  readonly tabId: string;
  readonly kind: string;
  readonly multiple: boolean;
  readonly recordController: AbortController;
  readonly activeControllers: Set<AbortController>;
  dispose(): void;
}

export interface ExtensionRightSidebarRegistryOptions {
  readonly ctx: ClientContext;
  readonly document: Document;
  readonly extensionId: string;
  readonly activationId: string;
  readonly digest: string;
  readonly extensionSignal: AbortSignal;
  readonly readSessionById: (sessionId: string) => WebExtensionActiveSession | null;
  readonly subscribeSessionById: (
    sessionId: string,
    listener: (session: WebExtensionActiveSession | null) => void,
  ) => () => void;
}

/** Manages all `api.rightSidebar` tab registrations owned by one extension activation generation. */
export class ExtensionRightSidebarRegistry {
  private readonly tabs = new Map<string, RegisteredRightSidebarTabRecord>();
  private disposed = false;

  constructor(private readonly options: ExtensionRightSidebarRegistryOptions) {}

  registerTab(tab: WebExtensionRightSidebarTab): () => void {
    this.guard();
    const {
      ctx,
      document: doc,
      extensionId,
      activationId,
      digest,
      extensionSignal,
      readSessionById,
      subscribeSessionById,
    } = this.options;

    if (!tab || typeof tab !== "object") {
      throw new Error(`Web extension "${extensionId}" rightSidebar.registerTab requires an object`);
    }
    const tabId = typeof tab.id === "string" ? tab.id.trim() : "";
    if (tabId.length === 0 || tabId.length > MAX_TAB_ID_LENGTH) {
      throw new Error(
        `Web extension "${extensionId}" rightSidebar tab requires a non-empty string id`,
      );
    }
    const defaultTitle = normalizeLocalizedText(tab.title);
    if (defaultTitle === undefined) {
      throw new Error(
        `Web extension "${extensionId}" rightSidebar tab "${tabId}" requires a valid title`,
      );
    }
    const rawDescription = tab.description;
    const defaultDescription =
      rawDescription === undefined ? undefined : normalizeLocalizedText(rawDescription);
    if (rawDescription !== undefined && defaultDescription === undefined) {
      throw new Error(
        `Web extension "${extensionId}" rightSidebar tab "${tabId}" has an invalid description`,
      );
    }
    const render = tab.render;
    if (typeof render !== "function") {
      throw new Error(
        `Web extension "${extensionId}" rightSidebar tab "${tabId}" requires a render function`,
      );
    }
    const validatedIcon =
      tab.icon === undefined
        ? undefined
        : validateRightSidebarIconUrl(tab.icon, {
            extensionId,
            activationId,
            digest,
            document: doc,
          });

    const slots = ctx.get("slots");
    if (slots === undefined) {
      throw new Error("Slot registry is unavailable");
    }
    const sidebarRightTabs = getSidebarRightTabsService(ctx);
    if (sidebarRightTabs === undefined) {
      throw new Error("Right sidebar tab registry is unavailable");
    }

    // Re-registering the same tab id within the same extension replaces the previous registration.
    this.tabs.get(tabId)?.dispose();

    const kind = rightSidebarTabKind(extensionId, tabId);
    const multiple = tab.multiple === true;
    const keepMounted = tab.keepMounted === true;
    const showInGuide = tab.showInGuide !== false;
    const pinInStrip = tab.pinInStrip === true;
    const TabIcon = createTabIconComponent(validatedIcon);
    const titleOverrides = createTitleOverrideStore();
    const boundTitleCleanups = new Map<string, () => void>();
    const bindTitleOverrideCleanup = (overrideKey: string, signal: AbortSignal): void => {
      if (boundTitleCleanups.has(overrideKey)) return;
      const onOccurrenceAbort = (): void => {
        boundTitleCleanups.delete(overrideKey);
        titleOverrides.delete(overrideKey);
      };
      const detach = (): void => {
        signal.removeEventListener("abort", onOccurrenceAbort);
        boundTitleCleanups.delete(overrideKey);
      };
      boundTitleCleanups.set(overrideKey, detach);
      signal.addEventListener("abort", onOccurrenceAbort, { once: true });
    };
    const recordController = new AbortController();
    const activeControllers = new Set<AbortController>();
    const registrationOrder = nextRightTabGuideOrder++;

    const TitleComponent = ({
      sessionId,
      useTabInfo,
    }: PropsRuntime<"sidebar.right.pane.tab.title">): ReactNode => {
      const { tab: record } = useTabInfo();
      const overrideKey = `${sessionId}:${record.id}`;
      // Subscribe to host locale so language switches re-resolve localized titles live.
      useHostLocale(ctx);
      const override = useSyncExternalStore(
        (listener) => titleOverrides.subscribe(listener),
        () => titleOverrides.get(overrideKey),
        () => titleOverrides.get(overrideKey),
      );
      const label = resolveContributionTitle(
        ctx,
        (override ?? defaultTitle) as WebExtensionLocalizedText,
      );
      return (
        <>
          <span className={css.titleIcon}>
            <TabIcon size={14} />
          </span>
          {label}
        </>
      );
    };

    const BodyComponent = ({
      sessionId,
      useTabInfo,
    }: PropsRuntime<"sidebar.right.pane.tab">): ReactNode => {
      const { tab: tabRecord } = useTabInfo();
      const locale = useHostLocale(ctx);
      const colorScheme = useHostColorScheme(ctx);
      const containerRef = useRef<HTMLDivElement | null>(null);
      const activeMountControllerRef = useRef<AbortController | null>(null);
      const activeMountElRef = useRef<HTMLDivElement | null>(null);
      const localeRef = useRef(locale);
      localeRef.current = locale;

      const latestParamsRef = useRef<JsonValue | undefined>(undefined);
      const paramsInitializedRef = useRef(false);
      if (!paramsInitializedRef.current) {
        paramsInitializedRef.current = true;
        latestParamsRef.current = cloneJsonValue(
          tabRecord.navigation.params as JsonValue | undefined,
        );
      }
      const lastNavRevisionRef = useRef<number>(tabRecord.navigation.revision);
      const paramsListenersRef = useRef<Set<(params: JsonValue | undefined) => void>>(new Set());

      useEffect(() => {
        if (activeMountElRef.current !== null) {
          activeMountElRef.current.lang = toExtensionLocale(locale);
        }
      }, [locale]);

      useEffect(() => {
        if (tabRecord.navigation.revision === lastNavRevisionRef.current) return;
        lastNavRevisionRef.current = tabRecord.navigation.revision;
        const nextParams = cloneJsonValue(tabRecord.navigation.params as JsonValue | undefined);
        latestParamsRef.current = nextParams;
        const isInactive = (): boolean =>
          extensionSignal.aborted ||
          recordController.signal.aborted ||
          tabRecord.signal.aborted ||
          activeMountControllerRef.current === null ||
          activeMountControllerRef.current.signal.aborted;
        if (isInactive()) return;
        for (const listener of [...paramsListenersRef.current]) {
          if (isInactive()) break;
          if (!paramsListenersRef.current.has(listener)) continue;
          try {
            void Promise.resolve(listener(cloneJsonValue(nextParams))).catch((error: unknown) => {
              console.error(
                `[web-native-extensions] rightSidebar onParamsChange failed (${extensionId}/${tabId})`,
                error,
              );
            });
          } catch (error) {
            console.error(
              `[web-native-extensions] rightSidebar onParamsChange failed (${extensionId}/${tabId})`,
              error,
            );
          }
        }
      }, [tabRecord.navigation.revision, tabRecord.navigation.params, tabRecord.signal]);

      useEffect(() => {
        const host = containerRef.current;
        if (
          host === null ||
          extensionSignal.aborted ||
          recordController.signal.aborted ||
          tabRecord.signal.aborted
        ) {
          return;
        }

        const overrideKey = `${sessionId}:${tabRecord.id}`;
        const mountController = new AbortController();
        const mountEl = host.ownerDocument.createElement("div");
        mountEl.className = css.mount;
        mountEl.lang = toExtensionLocale(localeRef.current);
        host.replaceChildren(mountEl);

        activeMountControllerRef.current = mountController;
        activeMountElRef.current = mountEl;
        activeControllers.add(mountController);
        const unsubscribers = new Set<() => void>();
        let cleaned = false;
        let mountReleased = false;
        let errorEl: HTMLDivElement | null = null;
        let disposeFn: WebExtensionDispose | undefined;

        const isMountStale = (): boolean =>
          cleaned ||
          mountReleased ||
          mountController.signal.aborted ||
          extensionSignal.aborted ||
          recordController.signal.aborted ||
          tabRecord.signal.aborted ||
          activeMountElRef.current !== mountEl;

        const onAbort = (): void => {
          teardown();
        };

        const releaseMount = (): void => {
          if (mountReleased) return;
          mountReleased = true;
          activeControllers.delete(mountController);
          if (activeMountControllerRef.current === mountController) {
            activeMountControllerRef.current = null;
          }
          if (activeMountElRef.current === mountEl) {
            activeMountElRef.current = null;
          }
          if (!mountController.signal.aborted) mountController.abort();
          for (const unsub of [...unsubscribers]) {
            try {
              unsub();
            } catch (error) {
              console.error(
                `[web-native-extensions] rightSidebar tab unsubscribe failed (${extensionId}/${tabId})`,
                error,
              );
            }
          }
          unsubscribers.clear();
          paramsListenersRef.current.clear();
          const currentDispose = disposeFn;
          disposeFn = undefined;
          runTabDisposerSafely(extensionId, tabId, currentDispose);
          mountEl.replaceChildren();
          mountEl.remove();
        };

        const teardown = (): void => {
          if (cleaned) return;
          cleaned = true;
          extensionSignal.removeEventListener("abort", onAbort);
          recordController.signal.removeEventListener("abort", onAbort);
          tabRecord.signal.removeEventListener("abort", onAbort);
          releaseMount();
          if (errorEl !== null) {
            errorEl.replaceChildren();
            errorEl.remove();
            errorEl = null;
          }
        };

        const handleRenderFailure = (error: unknown): void => {
          console.error(
            `[web-native-extensions] rightSidebar tab render failed (${extensionId}/${tabId})`,
            error,
          );
          if (isMountStale()) return;
          releaseMount();
          if (
            cleaned ||
            extensionSignal.aborted ||
            recordController.signal.aborted ||
            tabRecord.signal.aborted ||
            containerRef.current !== host ||
            activeMountElRef.current !== null
          ) {
            return;
          }
          const nextErrorEl = host.ownerDocument.createElement("div");
          nextErrorEl.className = css.mount;
          nextErrorEl.lang = localeRef.current.startsWith("es")
            ? "es"
            : toExtensionLocale(localeRef.current);
          renderTabErrorState(nextErrorEl, localeRef.current, error);
          errorEl = nextErrorEl;
          host.replaceChildren(nextErrorEl);
        };

        extensionSignal.addEventListener("abort", onAbort, { once: true });
        recordController.signal.addEventListener("abort", onAbort, { once: true });
        tabRecord.signal.addEventListener("abort", onAbort, { once: true });

        const context: WebExtensionRightSidebarTabContext = {
          signal: mountController.signal,
          tabId: tabRecord.id,
          sessionId,
          get session() {
            return readSessionById(sessionId);
          },
          onSessionChange(listener) {
            if (typeof listener !== "function") {
              throw new Error(
                `Web extension "${extensionId}" rightSidebar onSessionChange requires a function`,
              );
            }
            if (mountController.signal.aborted) return () => undefined;
            const unsub = subscribeSessionById(sessionId, listener);
            const stop = (): void => {
              unsubscribers.delete(stop);
              unsub();
            };
            unsubscribers.add(stop);
            return stop;
          },
          get params() {
            return cloneJsonValue(latestParamsRef.current);
          },
          onParamsChange(listener) {
            if (typeof listener !== "function") {
              throw new Error(
                `Web extension "${extensionId}" rightSidebar onParamsChange requires a function`,
              );
            }
            if (mountController.signal.aborted) return () => undefined;
            paramsListenersRef.current.add(listener);
            const stop = (): void => {
              paramsListenersRef.current.delete(listener);
              unsubscribers.delete(stop);
            };
            unsubscribers.add(stop);
            return stop;
          },
          setTitle(nextTitle) {
            if (mountController.signal.aborted || tabRecord.signal.aborted) return;
            if (nextTitle === null) {
              boundTitleCleanups.get(overrideKey)?.();
              titleOverrides.delete(overrideKey);
              return;
            }
            const normalizedTitle = normalizeLocalizedText(nextTitle);
            if (normalizedTitle === undefined) {
              throw new Error(
                `Web extension "${extensionId}" rightSidebar setTitle requires a non-empty string, localized text, or null`,
              );
            }
            bindTitleOverrideCleanup(overrideKey, tabRecord.signal);
            titleOverrides.set(overrideKey, normalizedTitle);
          },
          close() {
            if (mountController.signal.aborted || tabRecord.signal.aborted) return;
            tabRecord.actions.close();
          },
        };

        try {
          const result = render(mountEl, context);
          if (
            result !== undefined &&
            result !== null &&
            typeof (result as PromiseLike<unknown>).then === "function"
          ) {
            void Promise.resolve(result).then((resolved) => {
              if (isMountStale()) {
                runTabDisposerSafely(
                  extensionId,
                  tabId,
                  typeof resolved === "function" ? resolved : undefined,
                );
                mountEl.replaceChildren();
                mountEl.remove();
                return;
              }
              if (typeof resolved === "function") {
                disposeFn = resolved;
              }
            }, handleRenderFailure);
          } else if (typeof result === "function") {
            if (isMountStale()) {
              runTabDisposerSafely(extensionId, tabId, result);
              mountEl.replaceChildren();
              mountEl.remove();
            } else {
              disposeFn = result;
            }
          }
        } catch (error) {
          handleRenderFailure(error);
        }

        return teardown;
      }, [sessionId, tabRecord.id, tabRecord.signal]);

      return (
        <div
          ref={containerRef}
          className={css.host}
          lang={toExtensionLocale(locale)}
          style={{ colorScheme }}
          data-cx-color-scheme={colorScheme}
          data-cx-web-ext-right-tab={`${extensionId}:${tabId}`}
          data-cx-web-ext-id={extensionId}
          data-cx-web-ext-tab-id={tabId}
        />
      );
    };

    const teardowns: Array<() => void> = [];
    const rollbackTeardowns = (): void => {
      for (const release of teardowns.splice(0).reverse()) {
        try {
          release();
        } catch (error) {
          console.error(
            `[web-native-extensions] failed to unregister rightSidebar tab (${extensionId}/${tabId})`,
            error,
          );
        }
      }
    };

    try {
      // Register body and title slots first so any persisted tab waiting for this kind hydrates immediately.
      teardowns.push(
        slots.inject("sidebar.right.pane.tab", () =>
          slots.register({ name: "sidebar.right.pane.tab", key: kind }, BodyComponent),
        ),
      );
      teardowns.push(
        slots.inject("sidebar.right.pane.tab.title", () =>
          slots.register({ name: "sidebar.right.pane.tab.title", key: kind }, TitleComponent),
        ),
      );

      const definition: SidebarRightTabDefinition = {
        id: kind,
        kind,
        multiple,
        keepMounted,
        priority: "extension",
        title: () => resolveContributionTitle(ctx, defaultTitle),
        ...(showInGuide
          ? {
              guide: [
                {
                  id: "open",
                  order: registrationOrder,
                  title: () => resolveContributionTitle(ctx, defaultTitle),
                  ...(defaultDescription === undefined
                    ? {}
                    : {
                        description: () => resolveContributionTitle(ctx, defaultDescription),
                      }),
                  icon: TabIcon,
                },
              ],
            }
          : {}),
      };
      teardowns.push(sidebarRightTabs.register(definition));

      if (pinInStrip) {
        const StripActionButton = ({
          sessionId,
          activeTabKind,
          activeTabId,
        }: PropsRuntime<"sidebar.right.strip.action"> &
          SidebarRightStripActionOwnerProps): ReactNode => {
          useHostLocale(ctx);
          const label = resolveContributionTitle(ctx, defaultTitle);
          const isActive = activeTabKind === kind;
          return (
            <Tooltip label={label} side="bottom" delayMs={500}>
              <button
                type="button"
                className={
                  isActive
                    ? `${css.stripActionButton} ${css.stripActionButtonActive}`
                    : css.stripActionButton
                }
                aria-label={label}
                aria-pressed={isActive}
                data-cx-web-ext-right-strip-action={`${extensionId}:${tabId}`}
                onClick={() => {
                  this.openFromStrip(sessionId, kind, multiple, activeTabKind, activeTabId);
                }}
              >
                <TabIcon size={16} />
              </button>
            </Tooltip>
          );
        };
        teardowns.push(
          slots.inject("sidebar.right.strip.action", () =>
            slots.register(
              { name: "sidebar.right.strip.action", id: kind, order: registrationOrder },
              StripActionButton,
            ),
          ),
        );
      }
    } catch (error) {
      rollbackTeardowns();
      throw error;
    }

    let released = false;
    const record: RegisteredRightSidebarTabRecord = {
      tabId,
      kind,
      multiple,
      recordController,
      activeControllers,
      dispose: () => {
        if (released) return;
        released = true;
        if (this.tabs.get(tabId) === record) {
          this.tabs.delete(tabId);
        }
        if (!recordController.signal.aborted) recordController.abort();
        for (const controller of [...activeControllers]) {
          if (!controller.signal.aborted) controller.abort();
        }
        activeControllers.clear();
        for (const detach of [...boundTitleCleanups.values()]) {
          detach();
        }
        boundTitleCleanups.clear();
        titleOverrides.clear();

        // Close open tabs of this kind across all adopted sessions before removing body/title slots.
        try {
          getSidebarRightService(ctx)?.closeTabsOfKind?.(kind);
        } catch (error) {
          console.error(
            `[web-native-extensions] failed to close rightSidebar tabs (${extensionId}/${tabId})`,
            error,
          );
        }

        rollbackTeardowns();
      },
    };
    this.tabs.set(tabId, record);
    return record.dispose;
  }

  openTab(rawId: string, options?: WebExtensionRightSidebarOpenOptions): boolean {
    this.guard();
    const tabId = typeof rawId === "string" ? rawId.trim() : "";
    if (!tabId) return false;
    const record = this.tabs.get(tabId);
    if (record === undefined) return false;
    const sidebarRight = getSidebarRightService(this.options.ctx);
    if (sidebarRight === undefined) return false;
    const sessionId = sidebarRight.mounted.getSnapshot();
    if (sessionId === undefined) return false;

    const params = options?.params === undefined ? undefined : cloneJsonValue(options.params);
    const shouldReveal = options?.revealIfOpened ?? !record.multiple;

    try {
      if (shouldReveal) {
        const existing = sidebarRight.tabsIn(sessionId).find((item) => item.kind === record.kind);
        if (existing !== undefined) {
          if (!sidebarRight.isExpanded()) {
            sidebarRight.toggleExpanded();
          }
          sidebarRight.focus(existing.id);
          if (params !== undefined) {
            sidebarRight.tabDomain?.navigate(sessionId, existing.id, {
              address: existing.contentId,
              params,
            });
          }
          return true;
        }
      }
      const active = sidebarRight.active();
      sidebarRight.openTab(record.kind, {
        ...(params === undefined ? {} : { params }),
        ...(options?.revealIfOpened === undefined
          ? {}
          : { revealIfOpened: options.revealIfOpened }),
        ...(active?.kind === "guide" ? { replaceTab: active.id } : {}),
      });
      return true;
    } catch (error) {
      console.debug(
        `[web-native-extensions] rightSidebar.openTab skipped (${this.options.extensionId}/${tabId})`,
        error,
      );
      return false;
    }
  }

  toggleTab(rawId: string, options?: WebExtensionRightSidebarOpenOptions): boolean {
    this.guard();
    const tabId = typeof rawId === "string" ? rawId.trim() : "";
    if (!tabId) return false;
    const record = this.tabs.get(tabId);
    if (record === undefined) return false;
    const sidebarRight = getSidebarRightService(this.options.ctx);
    if (sidebarRight === undefined) return false;
    if (sidebarRight.mounted.getSnapshot() === undefined) return false;

    const active = sidebarRight.active();
    if (sidebarRight.isExpanded() && active?.kind === record.kind) {
      try {
        sidebarRight.close(active.id);
      } catch (error) {
        console.debug(
          `[web-native-extensions] rightSidebar.toggleTab close skipped (${this.options.extensionId}/${tabId})`,
          error,
        );
      }
      return false;
    }
    return this.openTab(tabId, options);
  }

  abortAll(): void {
    for (const record of this.tabs.values()) {
      if (!record.recordController.signal.aborted) record.recordController.abort();
      for (const controller of [...record.activeControllers]) {
        if (!controller.signal.aborted) controller.abort();
      }
      record.activeControllers.clear();
    }
  }

  disposeAll(): void {
    this.disposed = true;
    this.abortAll();
    for (const record of [...this.tabs.values()]) {
      record.dispose();
    }
    this.tabs.clear();
  }

  private openFromStrip(
    sessionId: string,
    kind: string,
    multiple: boolean,
    activeTabKind: string | undefined,
    activeTabId: TabId | undefined,
  ): void {
    const sidebarRight = getSidebarRightService(this.options.ctx);
    if (sidebarRight === undefined) return;
    try {
      if (!multiple) {
        const existing = sidebarRight.tabsIn(sessionId).find((item) => item.kind === kind);
        if (existing !== undefined) {
          if (!sidebarRight.isExpanded() && sidebarRight.mounted.getSnapshot() === sessionId) {
            sidebarRight.toggleExpanded();
          }
          if (sidebarRight.mounted.getSnapshot() === sessionId) {
            sidebarRight.focus(existing.id);
          } else {
            sidebarRight.openTabIn?.(sessionId, kind);
          }
          return;
        }
      }
      const openOptions =
        activeTabKind === "guide" && activeTabId !== undefined ? { replaceTab: activeTabId } : {};
      if (typeof sidebarRight.openTabIn === "function") {
        sidebarRight.openTabIn(sessionId, kind, openOptions);
      } else {
        sidebarRight.openTab(kind, openOptions);
      }
    } catch (error) {
      console.error(
        `[web-native-extensions] rightSidebar strip shortcut failed (${this.options.extensionId}/${kind})`,
        error,
      );
    }
  }

  private guard(): void {
    if (this.disposed) throw new Error(`Web extension "${this.options.extensionId}" is unloading`);
    this.options.extensionSignal.throwIfAborted();
  }
}
