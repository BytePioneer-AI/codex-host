import type {
  DesktopExtensionCategory,
  HostExtensionCatalogEntry,
  HostExtensionListItem,
} from "@codexhost/shared-contracts";
import { createRendererSettingsIcon, type RendererSettingsIconName } from "./icons.js";
import type { RendererSettingsMessages } from "./localization.js";

export type HostExtensionValidItem = Extract<HostExtensionListItem, { state: "valid" }>;
export type DesktopExtensionContentLocale = RendererSettingsMessages["locale"];
export type DesktopExtensionContentLocalePreference = "system" | DesktopExtensionContentLocale;

export const CONTENT_LOCALE_STORAGE_KEY = "codexhost.desktopExtensions.contentLocale";

export function readContentLocalePreference(
  ownerWindow: Window | null,
): DesktopExtensionContentLocalePreference {
  try {
    const storage =
      ownerWindow?.localStorage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
    const stored = storage?.getItem(CONTENT_LOCALE_STORAGE_KEY);
    if (stored === "system" || stored === "zh-CN" || stored === "en" || stored === "es")
      return stored;
  } catch {
    // Ignore restricted storage environments.
  }
  return "system";
}

const SAFE_ICON_DATA_URL_PATTERN =
  /^data:image\/(?:png|jpeg|webp|gif|avif|svg\+xml);base64,[A-Za-z0-9+/]+={0,2}$/u;

export type DesktopExtensionIconSize = "card" | "row" | "detail";

export interface CreateExtensionIconOptions {
  readonly document?: Document | undefined;
  readonly iconUrl?: string | null | undefined;
  readonly resolveIconUrl?: (() => Promise<string | null>) | undefined;
  readonly categories?: readonly DesktopExtensionCategory[] | undefined;
  readonly size: DesktopExtensionIconSize;
  readonly alt?: string | undefined;
}

export const EXTENSION_CATEGORY_ICON_MAP: Readonly<
  Record<DesktopExtensionCategory, RendererSettingsIconName>
> = Object.freeze({
  appearance: "category-appearance",
  interface: "category-interface",
  workflow: "category-workflow",
  analytics: "category-analytics",
  integrations: "category-integrations",
  tools: "category-tools",
});

export function parseSafeHttpUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : null;
  } catch {
    return null;
  }
}

export function resolveExtensionIconCategory(
  categories: readonly DesktopExtensionCategory[] | undefined,
): DesktopExtensionCategory {
  const primary = categories?.[0];
  if (primary && Object.hasOwn(EXTENSION_CATEGORY_ICON_MAP, primary)) {
    return primary;
  }
  return "tools";
}

export function parseSafeExtensionIconUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (SAFE_ICON_DATA_URL_PATTERN.test(trimmed)) return trimmed;
  return parseSafeHttpUrl(trimmed);
}

export function resolveInstalledExtensionIconUrl(
  installed: HostExtensionListItem | undefined,
  catalogOrIconUrl: HostExtensionCatalogEntry | string | undefined,
): string | undefined {
  const localIcon = installed?.state === "valid" ? installed.iconDataUrl : undefined;
  if (parseSafeExtensionIconUrl(localIcon)) return localIcon;
  const catalogIcon =
    typeof catalogOrIconUrl === "string" ? catalogOrIconUrl : catalogOrIconUrl?.icon;
  if (parseSafeExtensionIconUrl(catalogIcon)) return catalogIcon;
  return undefined;
}

export function createEl<K extends keyof HTMLElementTagNameMap>(
  document: Document,
  tag: K,
  className = "",
  text = "",
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
}

export function formatMessage(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/gu, (match, key: string) => values[key] ?? match);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, offset + chunkSize);
    let binary = "";
    for (const byte of chunk) {
      binary += String.fromCharCode(byte);
    }
    parts.push(binary);
  }
  return btoa(parts.join(""));
}

export function createExtensionIconElement(options: CreateExtensionIconOptions): HTMLSpanElement {
  const {
    document: targetDocument = document,
    iconUrl,
    resolveIconUrl,
    categories,
    size,
    alt = "",
  } = options;
  const category = resolveExtensionIconCategory(categories);
  const iconName = EXTENSION_CATEGORY_ICON_MAP[category];
  const glyphSize = size === "detail" ? 26 : 22;

  const container = createEl(
    targetDocument,
    "span",
    `settings-extensions-icon settings-extensions-icon--${size}`,
  );
  container.dataset.iconSize = size;
  container.dataset.iconCategory = category;
  container.dataset.iconKind = "fallback";
  container.dataset.iconName = iconName;
  container.setAttribute("aria-hidden", "true");

  const fallbackLayer = createEl(targetDocument, "span", "settings-extensions-icon__fallback");
  fallbackLayer.append(createRendererSettingsIcon(iconName, glyphSize));
  container.append(fallbackLayer);

  const attachImage = (safeUrl: string, onFallback?: () => void): void => {
    const image = createEl(targetDocument, "img", "settings-extensions-icon__img");
    image.src = safeUrl;
    image.alt = alt;
    image.loading = "lazy";
    image.setAttribute("decoding", "async");

    const markLoaded = (): void => {
      container.dataset.iconKind = "image";
      container.dataset.iconLoaded = "true";
      image.dataset.loaded = "true";
      fallbackLayer.dataset.hidden = "true";
    };

    const markFailed = (): void => {
      container.dataset.iconKind = "fallback";
      delete container.dataset.iconLoaded;
      delete fallbackLayer.dataset.hidden;
      image.remove();
      onFallback?.();
    };

    image.addEventListener("load", markLoaded);
    image.addEventListener("error", markFailed);
    container.append(image);
    if (image.complete && image.naturalWidth > 0) {
      markLoaded();
    }
  };

  const safeUrl = parseSafeExtensionIconUrl(iconUrl);
  if (resolveIconUrl && (!safeUrl || !safeUrl.startsWith("data:"))) {
    void resolveIconUrl().then((resolved) => {
      const safeResolved = parseSafeExtensionIconUrl(resolved);
      if (safeResolved) {
        attachImage(safeResolved);
      } else if (safeUrl) {
        attachImage(safeUrl);
      }
    });
  } else if (safeUrl) {
    attachImage(safeUrl);
  }

  return container;
}
